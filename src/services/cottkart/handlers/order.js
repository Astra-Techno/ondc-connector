const { pool } = require('../../../config/database');
const { onEvent, permanentError } = require('../events');
const { toStatus, cancelCode, DEFAULT_CANCEL_CODE } = require('../../ondc/statusMap');
const { moveOrder, saveInvoice, flushCallbacks } = require('../../ondc/orderEvents');
const { cancelId, isPending, isKnown, checkLines, applyPartCancel } = require('../../ondc/livePartCancel');
const { findOrder } = require('../../ondc/order.service');
const { toItemId } = require('../itemId');
const logger = require('../../../utils/logger');

// The live order an event is about. Retried when unknown: the event can be faster than our own /confirm.
const liveOrderId = async ({ ondc_order_id = null, cottkart_order_id = null }, tenantId) => {
  const [[row]] = await pool.query(
    'SELECT ondc_order_id FROM ondc_orders WHERE tenant_id = ? AND is_test = 0 AND (ondc_order_id = ? OR (? IS NULL AND cottkart_order_id = ?)) LIMIT 1',
    [tenantId, ondc_order_id, ondc_order_id, String(cottkart_order_id ?? '')]);
  if (!row) throw new Error(`No live order ${ondc_order_id || ''} / CottKart ${cottkart_order_id || ''}`);
  return row.ondc_order_id;
};
const isUrl = value => /^https?:\/\/\S+$/i.test(value) && value.length <= 500;
const known = (event, status) => toStatus(status) || (() => { throw permanentError(`${event}: unknown status "${status}"`); })();

// W5
onEvent('order.status_changed', async (data, { tenantId }) => {
  const id = await liveOrderId(data, tenantId);
  // A failed order is not a failed delivery; only a courier can report that (W7)
  if (data.status === 'failed') throw permanentError('order.status_changed: unknown status "failed"');
  const status = known('order.status_changed', data.status);
  if (status === 'cancelled') return logger.info(`Order ${id}: cancel waits for order.cancelled`);
  await moveOrder(id, status, { source: 'cottkart', detail: data.reason });
  await pool.query('UPDATE ondc_orders SET cottkart_synced_at = NOW() WHERE ondc_order_id = ?', [id]);
});

// W6 with items. ondc_cancel_id: the buyer's own cancel (B5), which we have normally applied already.
// True when it was (or is now) applied, false when nothing is left of the order: then it is a full cancel.
const partCancel = async (id, data, eventId) => {
  const { row } = await findOrder(id);
  const byBuyer = data.cancelled_by === 'buyer';
  if (byBuyer && !data.ondc_cancel_id) throw permanentError(`Order ${id}: part cancel by the buyer without ondc_cancel_id`);
  const cancel = data.ondc_cancel_id || cancelId(eventId);
  const lines = data.items.map(i => ({ item_id: toItemId(i.product_id, i.variant_id), qty: i.qty }));
  if (!isKnown(row, cancel)) {
    const checked = checkLines(row, lines);
    if (checked.problem) throw permanentError(`Order ${id}: part cancel: ${checked.problem}`);
    if (checked.all) return false;
    if (!isPending(row)) throw permanentError(`Order ${id}: part cancel is only possible while Pending, the order is ${row.status}`);
    const code = byBuyer && /^\d{3}$/.test(data.reason) ? data.reason : cancelCode(data.reason);
    if (!code) logger.warn(`Order ${id}: no ONDC code for cancel reason "${data.reason}", sending ${DEFAULT_CANCEL_CODE}`);
    await applyPartCancel(id, { id: cancel, lines, reasonId: code || DEFAULT_CANCEL_CODE, byBuyer, source: 'cottkart' });
  }
  await flushCallbacks(id);
  return true;
};

// W6
onEvent('order.cancelled', async (data, { tenantId, event_id }) => {
  const id = await liveOrderId(data, tenantId);
  if (data.items?.length && await partCancel(id, data, event_id)) return;
  const result = await moveOrder(id, 'cancelled', {
    source: 'cottkart', detail: `${data.reason || 'no reason'} by ${data.cancelled_by || 'unknown'}`,
    cancel: { reason_code: data.reason, cancelled_by: data.cancelled_by },
  });
  if (!result.changed && result.from !== 'cancelled' && !result.from.startsWith('rto_')) throw permanentError(`Order ${id} is ${result.from} here but cancelled in CottKart`);
});

// W7
onEvent('shipment.event', async (data, { tenantId }) => {
  const id = await liveOrderId(data, tenantId);
  const url = isUrl(data.tracking_url) ? data.tracking_url : null;
  if (data.tracking_url && !url) logger.warn(`Order ${id}: tracking url ignored, not a usable link`);
  await pool.query('UPDATE ondc_orders SET awb = COALESCE(?, awb), tracking_url = COALESCE(?, tracking_url), cottkart_synced_at = NOW() WHERE ondc_order_id = ?',
    [data.awb || null, url, id]);

  const shipment = String(data.status || '').toLowerCase();
  if (shipment === 'pending' || shipment === 'created') { // not picked up yet: with an AWB a courier is assigned
    if (data.awb) await moveOrder(id, 'agent_assigned', { source: 'cottkart', detail: `awb ${data.awb}` });
    return;
  }
  const status = known('shipment.event', data.status);
  if (status === 'cancelled') return logger.info(`Order ${id}: shipment cancelled, the order itself is not`);
  await moveOrder(id, status, { source: 'cottkart', detail: data.awb && `awb ${data.awb}` });
});

// W12
onEvent('invoice.ready', async (data, { tenantId }) => {
  const id = await liveOrderId(data, tenantId);
  if (!isUrl(data.invoice_url)) throw permanentError(`Order ${id}: invoice_url is not a usable link`);
  await saveInvoice(id, data.invoice_url);
});

module.exports = { liveOrderId };
