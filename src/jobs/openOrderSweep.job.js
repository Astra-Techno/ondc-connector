const cron = require('node-cron');
const { pool } = require('../config/database');
const { TERMINAL, refreshOrder } = require('../services/ondc/liveOrder');
const logger = require('../utils/logger');

// Asks CottKart about the open orders we heard nothing of for 2 hours. Never creates orders.
const sweepTenant = async tenantId => {
  // shortcut: 500 orders per tenant and hour, oldest first; raise it when a tenant has more silent open orders
  const [orders] = await pool.query(
    `SELECT * FROM ondc_orders WHERE tenant_id = ? AND is_test = 0 AND confirm_state = 'accepted' AND cottkart_order_id IS NOT NULL
       AND status NOT IN (?) AND updated_at < NOW() - INTERVAL 2 HOUR ORDER BY updated_at LIMIT 500`, [tenantId, TERMINAL]);
  if (!orders.length) return;
  let failed = 0;
  for (const order of orders) {
    await refreshOrder(order).catch(e => {
      failed++;
      logger.warn(`[OrderSweep] order ${order.ondc_order_id} (tenant ${tenantId}): ${e.message}`);
    });
  }
  await pool.query(
    `INSERT INTO sync_logs (tenant_id, sync_type, status, total_items, synced_items, failed_items, completed_at) VALUES (?, 'order', ?, ?, ?, ?, NOW())`,
    [tenantId, failed ? 'failed' : 'success', orders.length, orders.length - failed, failed]);
};

const runOpenOrderSweep = async () => {
  const [tenants] = await pool.query("SELECT DISTINCT tenant_id FROM ondc_orders WHERE is_test = 0 AND confirm_state = 'accepted' AND status NOT IN (?)", [TERMINAL]);
  for (const { tenant_id: tenantId } of tenants) {
    const lock = `ondc_order_sweep_${tenantId}`;
    const conn = await pool.getConnection(); // the lock belongs to this connection
    try {
      const [[{ ok }]] = await conn.query('SELECT GET_LOCK(?, 0) AS ok', [lock]);
      if (!ok) continue;
      try { await sweepTenant(tenantId); } finally { await conn.query('SELECT RELEASE_LOCK(?)', [lock]); }
    } catch (e) {
      logger.error(`[OrderSweep] tenant ${tenantId} failed: ${e.message}`);
    } finally {
      conn.release();
    }
  }
  await pool.query('DELETE FROM ondc_quotes WHERE updated_at < NOW() - INTERVAL 7 DAY');
};

const startOpenOrderSweep = () => {
  cron.schedule('7 * * * *', () => runOpenOrderSweep().catch(e => logger.error(`[OrderSweep] failed: ${e.message}`)));
  logger.info('[OrderSweep] Scheduler started (hourly)');
};

module.exports = { startOpenOrderSweep, runOpenOrderSweep };
