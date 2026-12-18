const { v5: uuidv5 } = require('uuid');
const { pool } = require('../../config/database');
const { sendCallback, updateOrderStatus, findOrder } = require('./order.service');
const { STATUS, toStatus, canMove, cancelCode, DEFAULT_CANCEL_CODE, rtoCode, DEFAULT_RTO_CODE } = require('./statusMap');
const { splitOrder, addRest, wholeOrder, loadParts } = require('./orderParts');
const { inTransaction } = require('./liveOrder');
const { cottkartClient } = require('../cottkart/client');
const { RETRY_MINUTES, permanentError } = require('../cottkart/events');
const logger = require('../../utils/logger');

// Loaded when needed: the controller may require this file itself
const builders = () => require('../../controllers/ondc.controller');

const MESSAGE_ID_NAMESPACE = '6f0c1d0e-5b7a-4c1e-9a53-2f6d1c0b7e11';
const WAITING_FOR_INVOICE = 'waiting for the invoice';
const IN_TRANSIT_OR_LATER = Object.keys(STATUS).filter(s => STATUS[s].rank >= STATUS.shipped.rank && STATUS[s].rank <= STATUS.delivered.rank);
const isRto = status => status.startsWith('rto_');

const isSide = type => ['Cancel', 'Return', 'RTO'].includes(type);

const gpsOf = vendor => {
  const pair = (vendor.latitude != null && vendor.longitude != null
    ? [vendor.latitude, vendor.longitude] : String(vendor.gps || '').split(',')).map(v => parseFloat(v));
  return pair.length === 2 && pair.every(Number.isFinite) ? pair.map(v => v.toFixed(6)).join(',') : undefined;
};
const shopAddress = vendor => ({
  locality: vendor.locality || vendor.address || undefined, city: vendor.city || undefined,
  area_code: vendor.pincode || undefined, state: vendor.state || undefined,
});

// The certified builders fill gaps with sample values. Here the pickup side, times and tracking are replaced by
// what we really know; what we don't know is left out.
const withRealData = (fulfillment, { row, vendor, agreed, pickedUpAt, deliveredAt, trackable }) => {
  const promised = agreed.fulfillments?.find(f => f.id === fulfillment.id) || {};
  const result = {
    ...fulfillment,
    tracking: trackable && !!row.tracking_url,
    start: {
      location: {
        id: agreed.provider?.locations?.[0]?.id,
        gps: gpsOf(vendor),
        descriptor: { name: vendor.business_name },
        address: shopAddress(vendor),
      },
      time: { range: promised.start?.time?.range, timestamp: pickedUpAt },
      // Code 2 = the merchant's order number, shown to the courier at pickup
      instructions: row.cottkart_order_id ? { code: '2', name: 'Order number', short_desc: row.cottkart_order_id } : undefined,
      contact: { phone: vendor.phone?.replace(/^\+91/, '') || undefined, email: vendor.email || undefined },
    },
    end: { ...promised.end, time: { range: promised.end?.time?.range, timestamp: deliveredAt } },
  };
  if (result.tracking) {
    result.tags = [...(fulfillment.tags || []).filter(t => t.code !== 'tracking'), { code: 'tracking', list: [
      { code: 'gps_enabled', value: 'no' }, { code: 'url_enabled', value: 'yes' }, { code: 'url', value: row.tracking_url },
    ] }];
  }
  return result;
};

// The contract requires the invoice from Order-picked-up on, so without one the callback waits (invoice.ready sends it).
const invoiceFor = async row => {
  if (row.invoice_url) return row.invoice_url;
  if (row.cottkart_order_id) try {
    const client = await cottkartClient(row.tenant_id);
    const { invoice_url } = await client.call('B3', { params: { id: row.cottkart_order_id } });
    if (invoice_url) {
      await pool.query('UPDATE ondc_orders SET invoice_url = ? WHERE id = ?', [invoice_url, row.id]);
      return invoice_url;
    }
  } catch (e) {
    logger.warn(`Order ${row.ondc_order_id}: invoice lookup failed: ${e.message}`);
  }
  throw Object.assign(new Error(WAITING_FOR_INVOICE), { waiting: true });
};

// What every message about an order is made from. With a conn the order stays locked until its transaction ends.
const loadOrder = async (ondcOrderId, conn = null) => {
  const db = conn || pool;
  const [[row]] = await db.query(`SELECT * FROM ondc_orders WHERE ondc_order_id = ?${conn ? ' FOR UPDATE' : ''}`, [ondcOrderId]);
  const agreed = row?.on_confirm?.order;   // quote, payment and terms exactly as both sides confirmed them, less what was cancelled
  if (!agreed) throw new Error('the order has no stored on_confirm');
  const [[vendor]] = await db.query('SELECT * FROM vendors WHERE id = ?', [row.vendor_id]);
  if (!vendor) throw new Error('the order has no vendor');
  const [[tenant]] = await db.query(
    `SELECT t.id, t.id AS tenant_id, oc.subscriber_id, oc.subscriber_url, oc.signing_private_key, oc.unique_key_id
     FROM tenants t JOIN tenant_ondc_config oc ON oc.tenant_id = t.id AND oc.is_active = 1 WHERE t.id = ? LIMIT 1`, [row.tenant_id]);
  if (!tenant) throw new Error(`tenant ${row.tenant_id} has no active ONDC settings`);

  const [history] = await db.query(
    'SELECT id, from_status, to_status, created_at FROM ondc_order_events WHERE ondc_order_id = ? ORDER BY id', [ondcOrderId]);
  return { row, vendor, agreed, tenant, history, ...await loadParts(row, db) };
};

// Replaces the sample values in a message made by a certified builder, and adds the cancelled and returned parts
const withRealOrder = (payload, { row, vendor, agreed, history }, rest, trackable = true) => {
  const timeOf = statuses => history.find(h => statuses.includes(h.to_status))?.created_at.toISOString();
  payload.payment = { ...agreed.payment, status: payload.payment.status };
  if (payload.tags) payload.tags = agreed.tags;
  const real = { row, vendor, agreed, trackable, pickedUpAt: timeOf(IN_TRANSIT_OR_LATER), deliveredAt: timeOf(['delivered']) };
  payload.fulfillments = payload.fulfillments.map(f => isSide(f.type) ? f : withRealData(f, real));
  return addRest(payload, rest);
};

// An order on its way back to the shop. The certified builder has sample reasons, attempts and addresses.
const buildRto = (stored, status) => {
  const { row, vendor, tenant, history } = stored;
  const { order, rest } = splitOrder(wholeOrder(stored));
  const payload = withRealOrder(builders().buildStatusPayload(row.ondc_order_id, order, 'RTO-Initiated', STATUS[status].order, vendor), stored, { items: [], fulfillments: [] }, false);
  const reason = row.cancel_reason_code || DEFAULT_RTO_CODE;
  const started = history.find(h => h.to_status === 'rto_initiated');
  const earlier = history.filter(h => h.id < started.id);
  const attempts = earlier.filter(h => h.to_status === 'delivery_failed').length;
  const [delivery] = payload.fulfillments;
  const rto = builders().buildRtoFulfillment(STATUS[status].fulfillment, reason, order, delivery);
  const tag = (code, values) => ({ code, list: Object.entries(values).filter(([, v]) => v).map(([k, v]) => ({ code: k, value: String(v) })) });
  delivery.tags = [
    tag('cancel_request', { retry_count: attempts, rto_id: rto.id, reason_id: reason, initiated_by: tenant.subscriber_id }),
    tag('precancel_state', { fulfillment_state: STATUS[toStatus(started.from_status)].fulfillment,
      updated_at: (earlier.at(-1)?.created_at || row.created_at).toISOString() }),
  ];
  rto.start = { location: delivery.end.location, contact: delivery.end.contact, time: { timestamp: started.created_at.toISOString() } };
  rto.end = { location: delivery.start.location, contact: delivery.start.contact };
  const ended = history.find(h => h.to_status === status && status !== 'rto_initiated');
  if (ended) rto.end.time = { timestamp: ended.created_at.toISOString() };
  payload.fulfillments = [delivery, rto];
  return addRest(payload, rest);
};

// The certified message for one stored event, filled with the real order
const buildCallback = async event => {
  const stored = await loadOrder(event.ondc_order_id);
  const { row, vendor, agreed, tenant } = stored;
  const history = stored.history = stored.history.filter(h => h.id <= event.id);
  const { message_id, order: ready } = event.callback_message || {};
  // The same id on every retry, so a buyer app that did get the first one can recognise the repeat
  const context = { ...row.raw_payload.context, message_id: message_id || uuidv5(`${row.ondc_order_id}:${event.id}`, MESSAGE_ID_NAMESPACE) };
  const callback = (action, order) => ({ uri: row.bap_uri, action, context, message: { order }, tenant });
  if (ready) return callback('on_update', ready);

  if (isRto(event.to_status)) {
    const payload = buildRto(stored, event.to_status);
    if (event.to_status !== 'rto_initiated') return callback('on_status', payload);
    return callback('on_cancel', { ...payload, cancellation: { cancelled_by: tenant.subscriber_id, reason: { id: row.cancel_reason_code || DEFAULT_RTO_CODE } } });
  }

  const state = STATUS[event.to_status];
  const cancelled = event.to_status === 'cancelled';
  const { order, rest } = splitOrder(wholeOrder(stored));
  let payload;
  if (cancelled) {
    const byBuyer = ['buyer', row.bap_id].includes(row.cancelled_by);
    payload = builders().buildCancelPayload(row.ondc_order_id,
      { ...order, updated_at: history.at(-2)?.created_at.toISOString() || agreed.updated_at }, vendor, {
        preCancelState: STATUS[toStatus(event.from_status)].fulfillment,
        reasonId: row.cancel_reason_code || DEFAULT_CANCEL_CODE,
        cancelledBy: byBuyer ? row.bap_id : tenant.subscriber_id,
        now: new Date(Date.now() + 1).toISOString(),
      });
  } else {
    payload = builders().buildStatusPayload(row.ondc_order_id, order, state.fulfillment, state.order, vendor);
    delete payload.documents;
    if (IN_TRANSIT_OR_LATER.includes(event.to_status)) payload.documents = [{ url: await invoiceFor(row), label: 'Invoice' }];
  }
  return callback(cancelled ? 'on_cancel' : 'on_status', withRealOrder(payload, stored, rest, !cancelled));
};

// Changes a live order while it is locked, and stores the on_update for its buyer app in the same transaction.
// work(stored, conn) → { to, detail, message: { order, message_id } }, or null when there is nothing to tell.
// Returns what work returned; flushCallbacks sends the message.
const changeOrder = (ondcOrderId, source, work) => inTransaction(async conn => {
  const stored = await loadOrder(ondcOrderId, conn);
  if (stored.row.is_test) throw permanentError(`Order ${ondcOrderId} is a certification order`);
  const change = await work(stored, conn);
  if (change) {
    await conn.query(
      `INSERT INTO ondc_order_events (ondc_order_id, from_status, to_status, source, detail, callback, callback_message)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      [ondcOrderId, stored.row.status, change.to, source, change.detail?.slice(0, 500) ?? null, JSON.stringify(change.message)]);
  }
  return change;
});

// Sends one callback and records the outcome. Returns false when it must be tried again later.
const deliver = async event => {
  const attempts = event.callback_attempts + 1;
  let state = 'pending', error = null, waiting = false;
  try {
    const { uri, action, context, message, tenant } = await buildCallback(event);
    const answer = await sendCallback(uri, action, context, message, tenant, 1); // we do the retrying
    if (event.to_status === 'part_cancelled' && answer.nackCode === '22501') await require('./livePartCancel').cancelWhole(event);
    const refused = answer.message?.ack?.status === 'NACK' || (answer.nackCode && answer.httpStatus < 500);
    if (answer.acked) state = 'sent';
    else if (refused && answer.nackCode !== '23001') [state, error] = ['nacked', `NACK ${answer.nackCode || 'without code'}`]; // 23001: the buyer app asks for a retry
    else error = `no ACK [${answer.nackCode || answer.httpStatus || 'no answer'}]`;
  } catch (e) {
    [error, waiting] = [String(e.message), !!e.waiting];
  }
  // A callback that only waits for its invoice is never given up
  if (state === 'pending' && !waiting && attempts > RETRY_MINUTES.length) state = 'failed';
  const minutes = state === 'pending' ? RETRY_MINUTES[Math.min(attempts, RETRY_MINUTES.length) - 1] : null;
  if (error) {
    const alarm = state !== 'pending' || attempts > RETRY_MINUTES.length;
    logger[alarm ? 'error' : 'warn'](`Order ${event.ondc_order_id}: callback for ${event.to_status} ${state}, attempt ${attempts}: ${error}`);
  }
  await pool.query(
    `UPDATE ondc_order_events SET callback = ?, callback_error = ?, callback_next_at = NOW() + INTERVAL ? MINUTE
     WHERE id = ? AND callback = 'pending' AND callback_attempts = ?`, [state, error?.slice(0, 500) ?? null, minutes, event.id, attempts]);
  return state !== 'pending';
};

// An invoice that never comes must not keep a cancel or a return to the shop from the buyer app
const skipWaitingForInvoice = async ondcOrderId => {
  const [result] = await pool.query(
    `UPDATE ondc_order_events e JOIN ondc_order_events later ON later.ondc_order_id = e.ondc_order_id AND later.id > e.id
       AND later.callback = 'pending' AND later.to_status IN ('cancelled', 'rto_initiated')
     SET e.callback = 'skipped' WHERE e.ondc_order_id = ? AND e.callback = 'pending' AND e.callback_error = ?`, [ondcOrderId, WAITING_FOR_INVOICE]);
  return result.affectedRows > 0;
};

// Sends what an order still owes its buyer app, oldest first. A later status waits for the earlier one.
// Claiming a row reserves it for 2 minutes, so it isn't sent twice at once and a crash only delays it.
const flushCallbacks = async ondcOrderId => {
  await skipWaitingForInvoice(ondcOrderId);
  for (;;) {
    const [[event]] = await pool.query(
      "SELECT * FROM ondc_order_events WHERE ondc_order_id = ? AND callback = 'pending' ORDER BY id LIMIT 1", [ondcOrderId]);
    if (!event) return;
    const [claim] = await pool.query(
      `UPDATE ondc_order_events SET callback_attempts = callback_attempts + 1, callback_next_at = NOW() + INTERVAL 2 MINUTE
       WHERE id = ? AND callback = 'pending' AND callback_attempts = ? AND (callback_next_at IS NULL OR callback_next_at <= NOW())`,
      [event.id, event.callback_attempts]);
    if (!claim.affectedRows) return;
    if (!await deliver(event) && !await skipWaitingForInvoice(ondcOrderId)) return;
  }
};

// After a request of the buyer app: it is there now, so earlier messages it did not answer don't wait for their next try
const answerBuyer = async ondcOrderId => {
  await pool.query(
    `UPDATE ondc_order_events SET callback_next_at = NULL
     WHERE ondc_order_id = ? AND callback = 'pending' AND callback_error IS NOT NULL AND callback_error <> ?`, [ondcOrderId, WAITING_FOR_INVOICE]);
  await flushCallbacks(ondcOrderId);
};

// Job: callbacks that failed, wait for an invoice, or were lost in a crash
const retryCallbacks = async () => {
  const [rows] = await pool.query(
    `SELECT e.ondc_order_id AS id FROM ondc_order_events e
     WHERE e.callback = 'pending' AND (e.callback_next_at IS NULL OR e.callback_next_at <= NOW())
       AND NOT EXISTS (SELECT 1 FROM ondc_order_events b WHERE b.ondc_order_id = e.ondc_order_id AND b.callback = 'pending' AND b.id < e.id)
     ORDER BY e.id LIMIT 20`);
  await Promise.all(rows.map(r => flushCallbacks(r.id).catch(e => logger.error(`Order ${r.id}: callback retry failed: ${e.message}`))));
};

// A person asks for a failed callback again; the job above sends it. False when it isn't failed any more, or when the
// buyer app already answered a later status: an older one would move the order back there.
const retryCallback = async (tenantId, ondcOrderId, eventId) => {
  const [result] = await pool.query(
    `UPDATE ondc_order_events e
       JOIN ondc_orders o ON o.ondc_order_id = e.ondc_order_id AND o.tenant_id = ?
       LEFT JOIN ondc_order_events later ON later.ondc_order_id = e.ondc_order_id AND later.id > e.id AND later.callback IN ('sent', 'nacked')
     SET e.callback = 'pending', e.callback_attempts = 0, e.callback_next_at = NULL, e.callback_error = NULL
     WHERE e.id = ? AND e.ondc_order_id = ? AND e.callback = 'failed' AND later.id IS NULL`, [tenantId, eventId, ondcOrderId]);
  return result.affectedRows > 0;
};

// Stores the invoice and sends the callbacks that were waiting for it
const saveInvoice = async (ondcOrderId, url) => {
  await pool.query('UPDATE ondc_orders SET invoice_url = ? WHERE ondc_order_id = ?', [url, ondcOrderId]);
  await pool.query(
    "UPDATE ondc_order_events SET callback_next_at = NULL WHERE ondc_order_id = ? AND callback = 'pending' AND callback_error = ?",
    [ondcOrderId, WAITING_FOR_INVOICE]);
  await flushCallbacks(ondcOrderId);
};

// Moves a live order and tells its buyer app: on_cancel for a cancel or a return to the shop, on_status for everything else.
// cancel = { reason_code: ONDC code or CottKart reason, cancelled_by: 'vendor', 'admin', 'courier', 'buyer' or a subscriber id }
// Returns the result of updateOrderStatus. A callback that fails does not throw: it is stored and retried.
const moveOrder = async (ondcOrderId, status, { source = 'cottkart', detail = null, cancel = null } = {}) => {
  let to = toStatus(status);
  if (!to) throw permanentError(`Unknown order status: ${status}`);
  const row = (await findOrder(ondcOrderId))?.row;
  if (!row) return { found: false, changed: false, from: null, to };
  if (row.is_test) throw permanentError(`Order ${ondcOrderId} is a certification order`);
  const from = toStatus(row.status) || 'confirmed';
  if (to === 'cancelled' && canMove(from, 'rto_initiated')) to = 'rto_initiated'; // after pickup a cancel is a return to the seller
  // The courier reports only the end: the buyer app must hear of the start first
  if (isRto(to) && to !== 'rto_initiated' && canMove(from, 'rto_initiated')) await moveOrder(ondcOrderId, 'rto_initiated', { source, detail, cancel });

  if (['cancelled', 'rto_initiated'].includes(to) && canMove(from, to)) {
    const back = to === 'rto_initiated';
    const byBuyer = ['buyer', row.bap_id].includes(cancel?.cancelled_by);
    const fallback = back ? DEFAULT_RTO_CODE : DEFAULT_CANCEL_CODE;
    const code = byBuyer && /^\d{3}$/.test(cancel.reason_code) ? cancel.reason_code : (back ? rtoCode : cancelCode)(cancel?.reason_code);
    if (!code && cancel) logger.warn(`Order ${ondcOrderId}: no ONDC code for cancel reason "${cancel.reason_code}", sending ${fallback}`);
    await pool.query('UPDATE ondc_orders SET cancel_reason_code = ?, cancelled_by = ? WHERE id = ? AND status = ?',
      [code || fallback, cancel?.cancelled_by || null, row.id, row.status]);
  }
  const result = await updateOrderStatus(ondcOrderId, to, { source, detail, tenantId: row.tenant_id, callback: true });
  if (result.changed) {
    await flushCallbacks(ondcOrderId).catch(e => logger.error(`Order ${ondcOrderId}: callback for ${to} not sent yet: ${e.message}`));
  }
  return result;
};

module.exports = { moveOrder, saveInvoice, retryCallbacks, retryCallback, changeOrder, flushCallbacks, answerBuyer, loadOrder, withRealOrder, buildRto, gpsOf, shopAddress };
