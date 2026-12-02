const { pool } = require('../config/database');
const { success, error } = require('../utils/response');
const { processPayoutViaCashfree, generateDailySettlements } = require('../services/settlement.service');
const logger = require('../utils/logger');

// ─── Kill switch: live payouts must be explicitly enabled ────────────
const LIVE_PAYOUTS_ENABLED = process.env.LIVE_PAYOUTS_ENABLED === 'true';

// ─── Helpers ─────────────────────────────────────────────────────────
const isDemo = (settlement) => settlement?.ondc_order_id?.startsWith('DEMO-');

async function auditLog(tenantId, { settlement_id, ondc_order_id, event_type, prev_status, new_status, details, operator, is_demo }) {
  try {
    await pool.query(`
      INSERT INTO settlement_audit_log
        (tenant_id, settlement_id, ondc_order_id, event_type, prev_status, new_status, details, operator, is_demo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [tenantId, settlement_id || null, ondc_order_id || null, event_type, prev_status || null, new_status || null,
        details ? JSON.stringify(details) : null, operator || 'system', is_demo ? 1 : 0]);
  } catch (e) {
    logger.warn('auditLog write failed:', e.message);
  }
}

// ─── GET / — list settlements ────────────────────────────────────────
const getSettlements = async (req, res) => {
  try {
    const { status, vendor_id, from, to, page = 1, per_page = 50 } = req.query;
    const limit  = parseInt(per_page);
    const offset = (parseInt(page) - 1) * limit;

    let where  = 'WHERE s.tenant_id = ?';
    const params = [req.tenant.id];

    if (status)    { where += ' AND s.status = ?';    params.push(status); }
    if (vendor_id) { where += ' AND s.vendor_id = ?'; params.push(vendor_id); }
    if (from)      { where += ' AND s.created_at >= ?'; params.push(from); }
    if (to)        { where += ' AND s.created_at <= ?'; params.push(to); }

    const [[{ total }]] = await pool.query(
      `SELECT COUNT(*) as total FROM settlements s ${where}`, params
    );

    const [settlements] = await pool.query(`
      SELECT s.*, v.business_name as vendor_name
      FROM settlements s
      LEFT JOIN vendors v ON v.id = s.vendor_id
      ${where}
      ORDER BY s.created_at DESC
      LIMIT ? OFFSET ?
    `, [...params, limit, offset]);

    return success(res, { settlements, total, page: parseInt(page) });
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── GET /stats — summary statistics ─────────────────────────────────
const getSettlementStats = async (req, res) => {
  try {
    const [[stats]] = await pool.query(`
      SELECT
        SUM(CASE WHEN status = 'pending'    THEN net_amount ELSE 0 END) as pending_amount,
        SUM(CASE WHEN status = 'processing' THEN net_amount ELSE 0 END) as processing_amount,
        SUM(CASE WHEN status = 'completed'  THEN net_amount ELSE 0 END) as completed_amount,
        SUM(CASE WHEN status = 'failed'     THEN net_amount ELSE 0 END) as failed_amount,
        SUM(net_amount) as total_obligations,
        SUM(CASE WHEN MONTH(created_at) = MONTH(NOW())
                  AND YEAR(created_at)  = YEAR(NOW())
                  THEN net_amount ELSE 0 END) as this_month,
        COUNT(*) as total_count,
        SUM(CASE WHEN ondc_order_id LIKE 'DEMO-%' THEN 1 ELSE 0 END) as demo_count
      FROM settlements WHERE tenant_id = ?
    `, [req.tenant.id]);

    // Reconciliation mismatch count
    let recon_mismatches = 0;
    try {
      const [[r]] = await pool.query(
        `SELECT COUNT(*) as cnt FROM settlement_reconciliation WHERE tenant_id = ? AND recon_status NOT IN ('matched','pending')`,
        [req.tenant.id]
      );
      recon_mismatches = r.cnt || 0;
    } catch (_) {}

    return success(res, {
      pending_amount:    parseFloat(stats.pending_amount)    || 0,
      processing_amount: parseFloat(stats.processing_amount) || 0,
      completed_amount:  parseFloat(stats.completed_amount)  || 0,
      failed_amount:     parseFloat(stats.failed_amount)     || 0,
      total_obligations: parseFloat(stats.total_obligations) || 0,
      this_month:        parseFloat(stats.this_month)        || 0,
      total_count:       stats.total_count                   || 0,
      demo_count:        stats.demo_count                    || 0,
      recon_mismatches,
      live_payouts_enabled: LIVE_PAYOUTS_ENABLED,
    });
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── GET /:id — settlement detail ────────────────────────────────────
const getSettlementById = async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT s.*, v.business_name as vendor_name,
             v.bank_account, v.bank_ifsc, v.gstin, v.phone as vendor_phone, v.email as vendor_email
      FROM settlements s
      LEFT JOIN vendors v ON v.id = s.vendor_id
      WHERE s.id = ? AND s.tenant_id = ?
    `, [req.params.id, req.tenant.id]);

    if (!rows.length) return error(res, 'Settlement not found', 404);

    const settlement = rows[0];

    // Fetch audit history for this settlement
    let audit_history = [];
    try {
      const [logs] = await pool.query(
        `SELECT * FROM settlement_audit_log WHERE settlement_id = ? AND tenant_id = ? ORDER BY created_at ASC`,
        [settlement.id, req.tenant.id]
      );
      audit_history = logs;
    } catch (_) {}

    // Fetch reconciliation entry
    let reconciliation = null;
    try {
      const [recon] = await pool.query(
        `SELECT * FROM settlement_reconciliation WHERE settlement_id = ? AND tenant_id = ? LIMIT 1`,
        [settlement.id, req.tenant.id]
      );
      reconciliation = recon[0] || null;
    } catch (_) {}

    return success(res, { ...settlement, audit_history, reconciliation });
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── POST /:id/process — real payout (blocked for demo + kill switch) ──
const processSettlement = async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT * FROM settlements WHERE id = ? AND tenant_id = ?`,
      [req.params.id, req.tenant.id]
    );
    if (!rows.length) return error(res, 'Settlement not found', 404);

    const settlement = rows[0];

    // Block demo settlements from real payout
    if (isDemo(settlement)) {
      return error(res, 'Cannot process real payout for demo settlement. Use /simulate-payout instead.', 400);
    }

    // Kill switch
    if (!LIVE_PAYOUTS_ENABLED) {
      return error(res, 'Live payouts are disabled (LIVE_PAYOUTS_ENABLED=false). Contact admin.', 403);
    }

    if (settlement.status !== 'pending') {
      return error(res, `Settlement already ${settlement.status}`, 400);
    }

    const result = await processPayoutViaCashfree(settlement);
    await auditLog(req.tenant.id, {
      settlement_id: settlement.id, ondc_order_id: settlement.ondc_order_id,
      event_type: 'payout_initiated', prev_status: 'pending', new_status: 'processing',
      details: { method: 'cashfree' }, operator: req.tenant.name || 'admin',
    });
    return success(res, result, 'Payout initiated');
  } catch (err) {
    logger.error('processSettlement failed:', err.message);
    return error(res, err.message);
  }
};

// ─── POST /:id/simulate-payout — demo-only payout simulation ────────
const simulatePayout = async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT * FROM settlements WHERE id = ? AND tenant_id = ?`,
      [req.params.id, req.tenant.id]
    );
    if (!rows.length) return error(res, 'Settlement not found', 404);

    const settlement = rows[0];

    if (!isDemo(settlement)) {
      return error(res, 'Simulate payout is only available for demo settlements', 400);
    }
    if (settlement.status !== 'pending' && settlement.status !== 'failed') {
      return error(res, `Settlement status is '${settlement.status}', cannot simulate`, 400);
    }

    // Step 1: Mark as processing
    await pool.query(`UPDATE settlements SET status = 'processing', updated_at = NOW() WHERE id = ?`, [settlement.id]);
    await auditLog(req.tenant.id, {
      settlement_id: settlement.id, ondc_order_id: settlement.ondc_order_id,
      event_type: 'simulated_payout_started', prev_status: settlement.status, new_status: 'processing',
      details: { simulation: true }, operator: req.tenant.name || 'admin', is_demo: true,
    });

    // Step 2: Mark as completed with DEMO UTR
    const demoUtr = `DEMO-UTR-${Date.now().toString(36).toUpperCase()}`;
    await pool.query(
      `UPDATE settlements SET status = 'completed', utr_number = ?, settlement_date = CURDATE(), updated_at = NOW() WHERE id = ?`,
      [demoUtr, settlement.id]
    );
    await auditLog(req.tenant.id, {
      settlement_id: settlement.id, ondc_order_id: settlement.ondc_order_id,
      event_type: 'simulated_payout_completed', prev_status: 'processing', new_status: 'completed',
      details: { simulation: true, demo_utr: demoUtr, note: 'This is a simulated payout — not a real bank transfer' },
      operator: req.tenant.name || 'admin', is_demo: true,
    });

    // Update reconciliation if exists
    try {
      await pool.query(
        `UPDATE settlement_reconciliation SET received_amount = expected_amount, recon_status = 'matched', updated_at = NOW()
         WHERE settlement_id = ? AND tenant_id = ? AND is_demo = 1`,
        [settlement.id, req.tenant.id]
      );
    } catch (_) {}

    return success(res, { utr: demoUtr, simulation: true }, 'Simulated payout completed');
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── POST /:id/simulate-failure — demo-only failure simulation ──────
const simulateFailure = async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT * FROM settlements WHERE id = ? AND tenant_id = ?`,
      [req.params.id, req.tenant.id]
    );
    if (!rows.length) return error(res, 'Settlement not found', 404);

    const settlement = rows[0];
    if (!isDemo(settlement)) return error(res, 'Only demo settlements', 400);
    if (settlement.status !== 'pending' && settlement.status !== 'processing') {
      return error(res, `Cannot fail a '${settlement.status}' settlement`, 400);
    }

    await pool.query(`UPDATE settlements SET status = 'failed', updated_at = NOW() WHERE id = ?`, [settlement.id]);
    await auditLog(req.tenant.id, {
      settlement_id: settlement.id, ondc_order_id: settlement.ondc_order_id,
      event_type: 'simulated_payout_failed', prev_status: settlement.status, new_status: 'failed',
      details: { simulation: true, reason: 'Simulated bank rejection' }, operator: req.tenant.name || 'admin', is_demo: true,
    });

    return success(res, { simulation: true }, 'Simulated payout failure');
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── POST /:id/retry — demo-only retry (reset to pending) ───────────
const simulateRetry = async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT * FROM settlements WHERE id = ? AND tenant_id = ?`,
      [req.params.id, req.tenant.id]
    );
    if (!rows.length) return error(res, 'Settlement not found', 404);

    const settlement = rows[0];
    if (!isDemo(settlement)) return error(res, 'Only demo settlements', 400);
    if (settlement.status !== 'failed') return error(res, 'Only failed settlements can be retried', 400);

    await pool.query(`UPDATE settlements SET status = 'pending', utr_number = NULL, updated_at = NOW() WHERE id = ?`, [settlement.id]);
    await auditLog(req.tenant.id, {
      settlement_id: settlement.id, ondc_order_id: settlement.ondc_order_id,
      event_type: 'simulated_retry', prev_status: 'failed', new_status: 'pending',
      details: { simulation: true }, operator: req.tenant.name || 'admin', is_demo: true,
    });

    return success(res, { simulation: true }, 'Settlement reset to pending for retry');
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── GET /report — CSV export ────────────────────────────────────────
const generateSettlementReport = async (req, res) => {
  try {
    const { from, to } = req.query;
    let where  = 'WHERE s.tenant_id = ?';
    const params = [req.tenant.id];
    if (from) { where += ' AND s.created_at >= ?'; params.push(from); }
    if (to)   { where += ' AND s.created_at <= ?'; params.push(to); }

    const [rows] = await pool.query(`
      SELECT s.id, s.ondc_order_id, v.business_name as vendor_name,
             s.amount, s.commission, s.net_amount,
             s.status, s.utr_number, s.created_at, s.settlement_date
      FROM settlements s
      LEFT JOIN vendors v ON v.id = s.vendor_id
      ${where}
      ORDER BY s.created_at DESC
    `, params);

    const csv = [
      'Settlement ID,Order ID,Vendor,Amount,Commission,Net Amount,Status,UTR,Date',
      ...rows.map(r => [
        r.id,
        r.ondc_order_id        || '',
        `"${r.vendor_name     || ''}"`,
        r.amount,
        r.commission,
        r.net_amount,
        r.status,
        r.utr_number           || '',
        r.settlement_date || new Date(r.created_at).toLocaleDateString('en-IN'),
      ].join(',')),
    ].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="settlements-${Date.now()}.csv"`);
    res.send(csv);
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── POST /generate-daily ────────────────────────────────────────────
const triggerDailySettlements = async (req, res) => {
  try {
    await generateDailySettlements();
    return success(res, null, 'Daily settlement generation triggered');
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── GET /reconciliation — reconciliation list ───────────────────────
const getReconciliation = async (req, res) => {
  try {
    const { recon_status } = req.query;
    let where = 'WHERE r.tenant_id = ?';
    const params = [req.tenant.id];
    if (recon_status) { where += ' AND r.recon_status = ?'; params.push(recon_status); }

    const [rows] = await pool.query(`
      SELECT r.*, v.business_name as vendor_name
      FROM settlement_reconciliation r
      LEFT JOIN vendors v ON v.id = r.vendor_id
      ${where}
      ORDER BY r.updated_at DESC
    `, params);

    return success(res, rows);
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── PUT /reconciliation/:id — update investigation ──────────────────
const updateReconciliation = async (req, res) => {
  try {
    const { action, notes } = req.body;
    const [rows] = await pool.query(
      `SELECT * FROM settlement_reconciliation WHERE id = ? AND tenant_id = ?`,
      [req.params.id, req.tenant.id]
    );
    if (!rows.length) return error(res, 'Reconciliation entry not found', 404);

    const recon = rows[0];
    const prevStatus = recon.investigation_status;
    let newStatus = prevStatus;
    let extraSql = '';

    switch (action) {
      case 'investigate':
        newStatus = 'investigating';
        extraSql = notes ? `, investigation_notes = CONCAT(COALESCE(investigation_notes,''), '\n[${new Date().toISOString()}] ', ?)` : '';
        break;
      case 'resolve':
        newStatus = 'resolved';
        extraSql = `, resolution_notes = ?, resolved_by = ?, resolved_at = NOW()`;
        break;
      case 'reopen':
        newStatus = 'reopened';
        extraSql = notes ? `, investigation_notes = CONCAT(COALESCE(investigation_notes,''), '\n[${new Date().toISOString()}] REOPENED: ', ?)` : '';
        break;
      default:
        return error(res, 'Invalid action. Use: investigate, resolve, reopen', 400);
    }

    const updateParams = [newStatus];
    if (action === 'resolve') {
      updateParams.push(notes || 'Resolved');
      updateParams.push(req.tenant.name || 'admin');
    } else if (notes) {
      updateParams.push(notes);
    }
    updateParams.push(req.params.id, req.tenant.id);

    await pool.query(
      `UPDATE settlement_reconciliation SET investigation_status = ?${extraSql}, updated_at = NOW() WHERE id = ? AND tenant_id = ?`,
      updateParams
    );

    await auditLog(req.tenant.id, {
      settlement_id: recon.settlement_id, ondc_order_id: recon.ondc_order_id,
      event_type: `recon_${action}`, prev_status: prevStatus, new_status: newStatus,
      details: { notes, recon_id: recon.id }, operator: req.tenant.name || 'admin',
      is_demo: recon.is_demo,
    });

    return success(res, { investigation_status: newStatus }, `Reconciliation ${action} recorded`);
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── GET /audit-log — full audit trail ───────────────────────────────
const getAuditLog = async (req, res) => {
  try {
    const { settlement_id, ondc_order_id, limit: lim = 100 } = req.query;
    let where = 'WHERE tenant_id = ?';
    const params = [req.tenant.id];
    if (settlement_id)  { where += ' AND settlement_id = ?';  params.push(settlement_id); }
    if (ondc_order_id)  { where += ' AND ondc_order_id = ?';  params.push(ondc_order_id); }

    const [logs] = await pool.query(
      `SELECT * FROM settlement_audit_log ${where} ORDER BY created_at DESC LIMIT ?`,
      [...params, parseInt(lim)]
    );
    return success(res, logs);
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── POST /demo/seed — seed demo data with reconciliation ───────────
const seedDemoSettlements = async (req, res) => {
  try {
    const DEMO_SETTLEMENTS = [
      { ondc_order_id: 'DEMO-ORD-001', amount: 598.00, commission: 29.90, net_amount: 568.10, status: 'pending',   days_ago: 1,  recon: { received: 568.10, status: 'matched' } },
      { ondc_order_id: 'DEMO-ORD-002', amount: 1250.00, commission: 62.50, net_amount: 1187.50, status: 'pending', days_ago: 1,  recon: { received: 1100.00, status: 'underpaid' } },
      { ondc_order_id: 'DEMO-ORD-003', amount: 320.00, commission: 16.00, net_amount: 304.00, status: 'pending',   days_ago: 2,  recon: { received: 0, status: 'missing' } },
      { ondc_order_id: 'DEMO-ORD-004', amount: 450.00, commission: 22.50, net_amount: 427.50, status: 'completed', days_ago: 5,  utr: 'DEMO-UTR-00001', recon: { received: 427.50, status: 'matched' } },
      { ondc_order_id: 'DEMO-ORD-005', amount: 890.00, commission: 44.50, net_amount: 845.50, status: 'completed', days_ago: 7,  utr: 'DEMO-UTR-00002', recon: { received: 900.00, status: 'overpaid' } },
      { ondc_order_id: 'DEMO-ORD-006', amount: 1500.00, commission: 75.00, net_amount: 1425.00, status: 'completed', days_ago: 10, utr: 'DEMO-UTR-00003', recon: { received: 1425.00, status: 'matched' } },
      { ondc_order_id: 'DEMO-ORD-007', amount: 275.00, commission: 13.75, net_amount: 261.25, status: 'failed',   days_ago: 3,  recon: { received: 0, status: 'missing' } },
      { ondc_order_id: 'DEMO-ORD-008', amount: 680.00, commission: 34.00, net_amount: 646.00, status: 'processing', days_ago: 1, recon: { received: 646.00, status: 'pending' } },
      { ondc_order_id: 'DEMO-ORD-009', amount: 350.00, commission: 17.50, net_amount: 332.50, status: 'completed', days_ago: 4, utr: 'DEMO-UTR-00004', recon: { received: 282.50, status: 'refund_adjusted', notes: 'Refund of ₹50 applied for IGM complaint DEMO-IGM-001' } },
    ];

    // Clean existing demo data
    await pool.query(`DELETE FROM settlements WHERE ondc_order_id LIKE 'DEMO-%' AND tenant_id = ?`, [req.tenant.id]);
    try {
      await pool.query(`DELETE FROM settlement_reconciliation WHERE ondc_order_id LIKE 'DEMO-%' AND tenant_id = ?`, [req.tenant.id]);
      await pool.query(`DELETE FROM settlement_audit_log WHERE ondc_order_id LIKE 'DEMO-%' AND tenant_id = ?`, [req.tenant.id]);
    } catch (_) {}

    for (const s of DEMO_SETTLEMENTS) {
      const settlementDate = new Date();
      settlementDate.setDate(settlementDate.getDate() - s.days_ago);
      const dateStr = settlementDate.toISOString().split('T')[0];

      const [result] = await pool.query(`
        INSERT INTO settlements
          (tenant_id, vendor_id, ondc_order_id, settlement_id,
           amount, commission, net_amount, currency,
           status, settlement_date, utr_number, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?)
      `, [
        req.tenant.id, 1,
        s.ondc_order_id, `DEMO-STL-${s.ondc_order_id.split('-').pop()}`,
        s.amount, s.commission, s.net_amount,
        s.status, dateStr, s.utr || null, settlementDate,
      ]);

      const settlementId = result.insertId;

      // Create reconciliation entry
      if (s.recon) {
        try {
          await pool.query(`
            INSERT INTO settlement_reconciliation
              (tenant_id, settlement_id, ondc_order_id, vendor_id,
               expected_amount, received_amount, recon_status,
               investigation_notes, is_demo)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
          `, [
            req.tenant.id, settlementId, s.ondc_order_id, 1,
            s.net_amount, s.recon.received, s.recon.status,
            s.recon.notes || null,
          ]);
        } catch (_) {}
      }

      // Create audit log entries
      try {
        await auditLog(req.tenant.id, {
          settlement_id: settlementId, ondc_order_id: s.ondc_order_id,
          event_type: 'settlement_created', prev_status: null, new_status: s.status,
          details: { amount: s.amount, commission: s.commission, net_amount: s.net_amount },
          operator: 'demo_seed', is_demo: true,
        });
        if (s.status === 'completed') {
          await auditLog(req.tenant.id, {
            settlement_id: settlementId, ondc_order_id: s.ondc_order_id,
            event_type: 'simulated_payout_completed', prev_status: 'pending', new_status: 'completed',
            details: { demo_utr: s.utr, simulation: true }, operator: 'demo_seed', is_demo: true,
          });
        }
        if (s.recon?.status && s.recon.status !== 'pending' && s.recon.status !== 'matched') {
          await auditLog(req.tenant.id, {
            settlement_id: settlementId, ondc_order_id: s.ondc_order_id,
            event_type: 'recon_discrepancy_detected', prev_status: null, new_status: s.recon.status,
            details: { expected: s.net_amount, received: s.recon.received, difference: s.recon.received - s.net_amount },
            operator: 'demo_seed', is_demo: true,
          });
        }
      } catch (_) {}
    }

    return success(res, { count: DEMO_SETTLEMENTS.length }, 'Demo settlements seeded with reconciliation');
  } catch (err) {
    return error(res, err.message);
  }
};

// ─── DELETE /demo/clean ──────────────────────────────────────────────
const cleanDemoSettlements = async (req, res) => {
  try {
    const [result] = await pool.query(
      `DELETE FROM settlements WHERE ondc_order_id LIKE 'DEMO-%' AND tenant_id = ?`,
      [req.tenant.id]
    );
    try {
      await pool.query(`DELETE FROM settlement_reconciliation WHERE ondc_order_id LIKE 'DEMO-%' AND tenant_id = ?`, [req.tenant.id]);
      await pool.query(`DELETE FROM settlement_audit_log WHERE ondc_order_id LIKE 'DEMO-%' AND tenant_id = ?`, [req.tenant.id]);
    } catch (_) {}
    return success(res, { removed: result.affectedRows }, 'Demo settlements cleaned');
  } catch (err) {
    return error(res, err.message);
  }
};

module.exports = {
  getSettlements,
  getSettlementById,
  processSettlement,
  simulatePayout,
  simulateFailure,
  simulateRetry,
  getSettlementStats,
  generateSettlementReport,
  triggerDailySettlements,
  seedDemoSettlements,
  cleanDemoSettlements,
  getReconciliation,
  updateReconciliation,
  getAuditLog,
};
