const { pool } = require('../config/database');
const { success, error } = require('../utils/response');
const { processPayoutViaCashfree, generateDailySettlements } = require('../services/settlement.service');
const logger = require('../utils/logger');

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
      LEFT JOIN vendors v     ON v.id = s.vendor_id
      ${where}
      ORDER BY s.created_at DESC
      LIMIT ? OFFSET ?
    `, [...params, limit, offset]);

    return success(res, { settlements, total, page: parseInt(page) });
  } catch (err) {
    return error(res, err.message);
  }
};

const getSettlementById = async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT s.*, v.business_name as vendor_name,
             v.bank_account, v.bank_ifsc
      FROM settlements s
      LEFT JOIN vendors v ON v.id = s.vendor_id
      WHERE s.id = ? AND s.tenant_id = ?
    `, [req.params.id, req.tenant.id]);

    if (!rows.length) return error(res, 'Settlement not found', 404);
    return success(res, rows[0]);
  } catch (err) {
    return error(res, err.message);
  }
};

const processSettlement = async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT * FROM settlements WHERE id = ? AND tenant_id = ?`,
      [req.params.id, req.tenant.id]
    );
    if (!rows.length) return error(res, 'Settlement not found', 404);

    const settlement = rows[0];
    if (settlement.status !== 'pending') {
      return error(res, `Settlement already ${settlement.status}`, 400);
    }

    const result = await processPayoutViaCashfree(settlement);
    return success(res, result, 'Payout initiated');
  } catch (err) {
    logger.error('processSettlement failed:', err.message);
    return error(res, err.message);
  }
};

const getSettlementStats = async (req, res) => {
  try {
    const [[stats]] = await pool.query(`
      SELECT
        SUM(CASE WHEN status = 'pending'   THEN net_amount ELSE 0 END) as pending_amount,
        SUM(CASE WHEN status = 'completed' THEN net_amount ELSE 0 END) as completed_amount,
        SUM(CASE WHEN status = 'failed'    THEN net_amount ELSE 0 END) as failed_amount,
        SUM(CASE WHEN MONTH(created_at) = MONTH(NOW())
                  AND YEAR(created_at)  = YEAR(NOW())
                  THEN net_amount ELSE 0 END)                          as this_month,
        COUNT(*) as total_count
      FROM settlements WHERE tenant_id = ?
    `, [req.tenant.id]);

    return success(res, {
      pending_amount:   stats.pending_amount   || 0,
      completed_amount: stats.completed_amount || 0,
      failed_amount:    stats.failed_amount    || 0,
      this_month:       stats.this_month       || 0,
      total_count:      stats.total_count      || 0,
    });
  } catch (err) {
    return error(res, err.message);
  }
};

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

const triggerDailySettlements = async (req, res) => {
  try {
    await generateDailySettlements();
    return success(res, null, 'Daily settlement generation triggered');
  } catch (err) {
    return error(res, err.message);
  }
};

const seedDemoSettlements = async (req, res) => {
  try {
    const DEMO_SETTLEMENTS = [
      { ondc_order_id: 'DEMO-ORD-001', amount: 598.00, commission: 29.90, net_amount: 568.10, status: 'pending', days_ago: 1 },
      { ondc_order_id: 'DEMO-ORD-002', amount: 1250.00, commission: 62.50, net_amount: 1187.50, status: 'pending', days_ago: 1 },
      { ondc_order_id: 'DEMO-ORD-003', amount: 320.00, commission: 16.00, net_amount: 304.00, status: 'pending', days_ago: 2 },
      { ondc_order_id: 'DEMO-ORD-004', amount: 450.00, commission: 22.50, net_amount: 427.50, status: 'completed', days_ago: 5, utr: 'DEMO-UTR-00001' },
      { ondc_order_id: 'DEMO-ORD-005', amount: 890.00, commission: 44.50, net_amount: 845.50, status: 'completed', days_ago: 7, utr: 'DEMO-UTR-00002' },
      { ondc_order_id: 'DEMO-ORD-006', amount: 1500.00, commission: 75.00, net_amount: 1425.00, status: 'completed', days_ago: 10, utr: 'DEMO-UTR-00003' },
      { ondc_order_id: 'DEMO-ORD-007', amount: 275.00, commission: 13.75, net_amount: 261.25, status: 'failed', days_ago: 3 },
      { ondc_order_id: 'DEMO-ORD-008', amount: 680.00, commission: 34.00, net_amount: 646.00, status: 'processing', days_ago: 1 },
    ];

    // Clean existing demo data
    await pool.query(`DELETE FROM settlements WHERE ondc_order_id LIKE 'DEMO-%' AND tenant_id = ?`, [req.tenant.id]);

    for (const s of DEMO_SETTLEMENTS) {
      const settlementDate = new Date();
      settlementDate.setDate(settlementDate.getDate() - s.days_ago);
      const dateStr = settlementDate.toISOString().split('T')[0];

      await pool.query(`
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
    }

    return success(res, { count: DEMO_SETTLEMENTS.length }, 'Demo settlements seeded');
  } catch (err) {
    return error(res, err.message);
  }
};

const cleanDemoSettlements = async (req, res) => {
  try {
    const [result] = await pool.query(
      `DELETE FROM settlements WHERE ondc_order_id LIKE 'DEMO-%' AND tenant_id = ?`,
      [req.tenant.id]
    );
    return success(res, { removed: result.affectedRows }, 'Demo settlements cleaned');
  } catch (err) {
    return error(res, err.message);
  }
};

module.exports = {
  getSettlements,
  getSettlementById,
  processSettlement,
  getSettlementStats,
  generateSettlementReport,
  triggerDailySettlements,
  seedDemoSettlements,
  cleanDemoSettlements,
};
