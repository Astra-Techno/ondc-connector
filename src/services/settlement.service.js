// What a vendor is owed per order. CottKart is the only one who pays; W11 (settlement.paid) tells us when it did.
const { pool } = require('../config/database');
const { withLock } = require('../utils/withLock');
const { toPaise, toRupees } = require('../utils/money');
const { permanentError } = require('./cottkart/events');
const { fromItemId } = require('./cottkart/itemId');
const { inTransaction } = require('./ondc/liveOrder');
const logger = require('../utils/logger');

const writeAudit = (conn, tenantId, { settlement_id, ondc_order_id, event_type, prev_status, new_status, details, operator, is_demo }) => conn.query(
  `INSERT INTO settlement_audit_log
     (tenant_id, settlement_id, ondc_order_id, event_type, prev_status, new_status, details, operator, is_demo)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [tenantId, settlement_id || null, ondc_order_id || null, event_type, prev_status || null, new_status || null,
    details ? JSON.stringify(details) : null, operator || 'system', is_demo ? 1 : 0]);

// The fee agreed at /confirm, on what is left of the order. In paise, or null when the order has none stored.
const finderFee = (payment, amount) => {
  const fee = payment?.['@ondc/org/buyer_app_finder_fee_amount'];
  if (toPaise(fee) === null) return null;
  switch (payment['@ondc/org/buyer_app_finder_fee_type']) {
    case 'amount': return Math.min(toPaise(fee), amount);
    case 'percent': return Math.round(amount * Math.round(Number(fee) * 1e4) / 1e6); // whole numbers until the last step
    default: return null;
  }
};

// { refunded, amount, fee, net } in paise
const figuresOf = async (order, conn) => {
  // total_amount is what is left after part cancels; their refund is counted below, so start from the agreed total
  const total = toPaise(order.raw_payload?.message?.order?.quote?.price?.value);
  const left = toPaise(order.total_amount);
  if (total === null || left === null) throw new Error(`order ${order.ondc_order_id} has no total`);
  const key = [order.tenant_id, order.ondc_order_id];
  const [[sums]] = await conn.query(
    `SELECT (SELECT SUM(amount) FROM ondc_refunds WHERE tenant_id = ? AND ondc_order_id = ?) AS refunds,
       (SELECT SUM(refund_amount) FROM ondc_returns WHERE tenant_id = ? AND ondc_order_id = ? AND status IN ('return_delivered', 'liquidated')) AS returned,
       (SELECT SUM(refund_amount) FROM issue_grievances WHERE tenant_id = ? AND order_id = ? AND status IN ('resolved', 'closed')
          AND resolution_action = 'REFUND') AS complained`, [...key, ...key, ...key]);
  // Every cancelled part, return and complaint ends in a refund.processed, so adding them up would count money twice.
  // They only count by themselves while their refund.processed has not come.
  const [refunds, returned, complained] = ['refunds', 'returned', 'complained'].map(k => toPaise(sums[k]) ?? 0);
  const refunded = Math.min(total, Math.max(refunds, total - left + Math.max(returned, complained)));
  const amount = total - refunded;
  const fee = finderFee(order.payment, amount);
  if (fee === null) throw new Error(`order ${order.ondc_order_id} has no finder fee stored`);
  return { refunded, amount, fee, net: amount - fee };
};

// Brings the settlement of a live order up to date; create: makes it when there is none. Returns the row, or null.
// What is paid, or being paid, is never rewritten: a later refund goes to adjustment_amount (negative = owed back by the vendor).
const settleOrder = (tenantId, orderId, { create = false } = {}) => inTransaction(async conn => {
  // The lock on the order makes the daily job and a refund wait for each other
  const [[order]] = await conn.query('SELECT * FROM ondc_orders WHERE tenant_id = ? AND ondc_order_id = ? AND is_test = 0 FOR UPDATE', [tenantId, orderId]);
  if (!order) throw new Error(`no live order ${orderId}`);
  const find = async () => (await conn.query('SELECT * FROM settlements WHERE tenant_id = ? AND ondc_order_id = ?', [tenantId, orderId]))[0][0] || null;
  const known = await find();
  if (!known && !create) return null;

  const f = await figuresOf(order, conn);
  const money = { amount: toRupees(f.amount), commission: toRupees(f.fee), net_amount: toRupees(f.net), refund_amount: toRupees(f.refunded) };
  const audit = (event_type, settlement, details) => writeAudit(conn, tenantId,
    { settlement_id: settlement.id, ondc_order_id: orderId, event_type, prev_status: known?.status, new_status: settlement.status, details });

  if (!known) {
    const [{ insertId }] = await conn.query('INSERT INTO settlements SET ?', [{ tenant_id: tenantId, vendor_id: order.vendor_id, ondc_order_id: orderId, ...money }]);
    await conn.query('UPDATE settlement_reconciliation SET settlement_id = ? WHERE tenant_id = ? AND ondc_order_id = ? AND settlement_id IS NULL',
      [insertId, tenantId, orderId]);
    await audit('settlement_created', { id: insertId, status: 'pending' }, money);
  } else if (['processing', 'completed'].includes(known.status)) {
    const adjustment = toRupees(f.net - toPaise(known.net_amount));
    if (adjustment === known.adjustment_amount) return known;
    await conn.query('UPDATE settlements SET adjustment_amount = ? WHERE id = ?', [adjustment, known.id]);
    await audit('settlement_adjusted', known, { adjustment_amount: adjustment, refunded: money.refund_amount });
  } else {
    if (Object.keys(money).every(k => money[k] === known[k])) return known;
    await conn.query('UPDATE settlements SET ? WHERE id = ?', [money, known.id]);
    await audit('settlement_recalculated', known, money);
  }
  return find();
});

// W11: CottKart paid the vendor for this order. The same payout again changes nothing.
const recordPayout = async (tenantId, orderId, { payoutId, paidAmount, utr, paidAt }) => {
  const row = await settleOrder(tenantId, orderId, { create: true });
  await inTransaction(async conn => {
    const [paid] = await conn.query(
      `UPDATE settlements SET status = 'completed', settlement_id = ?, paid_amount = ?, utr_number = ?, settlement_date = ?
       WHERE id = ? AND status <> 'completed'`, [payoutId, toRupees(paidAmount), utr, paidAt, row.id]);
    if (paid.affectedRows) {
      await writeAudit(conn, tenantId, { settlement_id: row.id, ondc_order_id: orderId, event_type: 'settlement_paid', prev_status: row.status,
        new_status: 'completed', details: { payout_id: payoutId, utr, paid_amount: toRupees(paidAmount) }, operator: 'cottkart' });
    }
    const [[now]] = await conn.query('SELECT settlement_id FROM settlements WHERE id = ?', [row.id]);
    if (now.settlement_id !== payoutId) throw permanentError(`order ${orderId} was already paid with payout ${now.settlement_id}`);
  });
};

const minutesOf = window => {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(window || '');
  return m && m.slice(1).some(Boolean) ? (m[1] || 0) * 1440 + (m[2] || 0) * 60 + Number(m[3] || 0) : null;
};
// The longest return window of the order's items, in minutes. Null when one can't be told.
// shortcut: the terms of the product today, since the order doesn't keep its own; store them at /confirm if CottKart changes them often
const returnWindow = async order => {
  const ids = (order.raw_payload?.message?.order?.items || []).map(i => `P${fromItemId(i.id)?.product_id}`);
  const [products] = await pool.query('SELECT external_product_id, is_returnable, return_window FROM products WHERE tenant_id = ? AND external_product_id IN (?)',
    [order.tenant_id, ['', ...ids]]);
  const windows = ids.map(id => products.find(p => p.external_product_id === id)).map(p => (p ? (p.is_returnable ? minutesOf(p.return_window) : 0) : null));
  return windows.length && !windows.includes(null) ? Math.max(...windows) : null;
};

// Daily: every live, delivered order without a settlement whose return window is over and that has no open return or complaint.
// Returns how many were made.
const generateDailySettlements = async (tenantId = null) => {
  let made = 0;
  await withLock('daily_settlements', async () => {
    const [orders] = await pool.query(
      `SELECT o.tenant_id, o.ondc_order_id, o.raw_payload, TIMESTAMPDIFF(MINUTE, o.delivered_at, NOW()) AS age
       FROM ondc_orders o LEFT JOIN settlements s ON s.tenant_id = o.tenant_id AND s.ondc_order_id = o.ondc_order_id
       WHERE o.status = 'delivered' AND o.is_test = 0 AND o.delivered_at IS NOT NULL AND s.id IS NULL AND (? IS NULL OR o.tenant_id = ?)
         AND NOT EXISTS (SELECT 1 FROM ondc_returns r WHERE r.tenant_id = o.tenant_id AND r.ondc_order_id = o.ondc_order_id
           AND r.status NOT IN ('return_rejected', 'return_delivered', 'liquidated'))
         AND NOT EXISTS (SELECT 1 FROM issue_grievances i WHERE i.tenant_id = o.tenant_id AND i.order_id = o.ondc_order_id
           AND i.status IN ('open', 'in_progress'))`, [tenantId, tenantId]);
    const runs = new Map(); // tenant → what its sync_logs row says
    for (const order of orders) {
      const run = runs.get(order.tenant_id) || { synced: 0, errors: [] };
      runs.set(order.tenant_id, run);
      try {
        const window = await returnWindow(order);
        if (window === null) throw new Error('the return window of its items is not known');
        if (order.age < window) continue;
        await settleOrder(order.tenant_id, order.ondc_order_id, { create: true });
        made++;
        run.synced++;
      } catch (e) {
        run.errors.push(`${order.ondc_order_id}: ${e.message}`);
        logger.error(`[Settlement] order ${order.ondc_order_id} (tenant ${order.tenant_id}) not settled: ${e.message}`);
      }
    }
    for (const [id, { synced, errors }] of runs) {
      await pool.query('INSERT INTO sync_logs SET ?, started_at = NOW(), completed_at = NOW()', [{ tenant_id: id, sync_type: 'settlement',
        status: errors.length ? 'failed' : 'success', records_synced: synced, records_failed: errors.length, error_message: errors.slice(0, 20).join('; ') || null }]);
    }
    logger.info(`[Settlement] ${made} settlement(s) made, ${orders.length - made} waiting`);
  });
  return made;
};

module.exports = { writeAudit, settleOrder, recordPayout, generateDailySettlements };
