const { pool } = require('../../../config/database');
const { onEvent } = require('../events');
const { moveReturn } = require('../../ondc/liveReturns');

// W8. A buyer app's return id is only unique within its order, so CottKart's own id goes first.
// Retried when unknown: the event can be faster than the answer to our own B6.
onEvent('return.status_changed', async (data, { tenantId, occurred_at }) => {
  const cottkartId = data.return_request_id == null ? null : String(data.return_request_id);
  const [rows] = await pool.query(
    `SELECT ondc_order_id, ondc_return_id, cottkart_return_id FROM ondc_returns
     WHERE tenant_id = ? AND (? IS NULL OR ondc_order_id = ?)
       AND (cottkart_return_id = ? OR (cottkart_return_id IS NULL AND ondc_return_id = ?))
     ORDER BY cottkart_return_id IS NULL LIMIT 2`,
    [tenantId, data.ondc_order_id ?? null, data.ondc_order_id ?? null, cottkartId, data.ondc_return_id ?? null]);
  if (!rows.length || (!rows[0].cottkart_return_id && rows.length > 1)) {
    throw new Error(`${rows.length ? 'More than one' : 'No'} return ${data.ondc_return_id || ''} / CottKart ${cottkartId || ''}`);
  }
  await moveReturn(rows[0].ondc_order_id, rows[0].ondc_return_id, data.status, { refundAmount: data.refund_amount, reason: data.reason, at: occurred_at });
});
