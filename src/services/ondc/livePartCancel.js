// Some items of a live order cancelled, by the shop (W6) or by the buyer (/update). The stored on_confirm.order is
// reduced, so every later message, quote and the settlement use what is left.
const { v5: uuidv5 } = require('uuid');
const { enqueue } = require('../cottkart/outbox');
const { changeOrder, moveOrder, withRealOrder } = require('./orderEvents');
const { splitOrder, wholeOrder, applyComplaints } = require('./orderParts');
const { STATUS, toStatus, canMove } = require('./statusMap');
const { runOutboxNow } = require('./liveOrder');
const logger = require('../../utils/logger');

// Loaded when needed: the controller requires this file itself
const builders = () => require('../../controllers/ondc.controller');

const ID_NAMESPACE = '0b1f3c52-6a0e-4b8e-8f3e-5f1d3a7c9b20';
// A short id that is the same each time the same request or event is handled
const cancelId = key => `C-${uuidv5(key, ID_NAMESPACE).slice(0, 8)}`;

// The contract allows a part cancel only while the fulfillment is Pending
const isPending = row => STATUS[toStatus(row.status)].fulfillment === 'Pending';
const isKnown = (row, id) => row.on_confirm.order.fulfillments.some(f => f.id === id);

// lines [{ item_id, qty }] against what is left of the order → { lines: [{ item, qty }], all } or { problem }
const checkLines = (row, lines) => {
  const { items } = splitOrder(wholeOrder({ row })).order;
  const wanted = new Map();
  for (const { item_id, qty } of lines) {
    if (!Number.isInteger(qty) || qty < 1) return { problem: `invalid quantity for ${item_id}` };
    wanted.set(item_id, (wanted.get(item_id) || 0) + qty);
  }
  const checked = [...wanted].map(([id, qty]) => ({ item: items.find(i => i.id === id), id, qty }));
  const wrong = checked.find(l => !l.item || l.qty > l.item.quantity.count);
  if (!checked.length || wrong) return { problem: wrong ? `${wrong.qty} x ${wrong.id} is not in the order` : 'no items', unknown: !!wrong && !wrong.item };
  return { lines: checked, all: items.every(i => wanted.get(i.id) === i.quantity.count) };
};

const saveOrder = (conn, row, order) => conn.query('UPDATE ondc_orders SET on_confirm = ?, total_amount = ?, items = ? WHERE id = ?',
  [JSON.stringify({ ...row.on_confirm, order }), order.quote.price.value, JSON.stringify(splitOrder(order).order.items), row.id]);

// Takes the items out of the order and stores the on_update. False when this cancel was applied before.
// messageId: the /update it answers.
const applyPartCancel = async (orderId, { id, lines, reasonId, byBuyer = false, messageId = null, source }) => {
  const change = await changeOrder(orderId, source, async (stored, conn) => {
    const { row, vendor, tenant, agreed } = stored;
    if (isKnown(row, id)) return null;
    const checked = checkLines(row, lines);
    if (checked.problem) throw new Error(`Order ${orderId}: part cancel ${id}: ${checked.problem}`);
    // The buyer's was agreed by CottKart a moment ago, so it counts even when the order has moved on since
    if (checked.all || !(byBuyer ? row.status !== 'cancelled' : canMove(toStatus(row.status), 'cancelled'))) throw new Error(`Order ${orderId}: part cancel ${id} is not possible any more`);

    // What is stored is without the refunds of complaints: wholeOrder adds those every time
    const { order, rest } = splitOrder(wholeOrder({ row }));
    const state = STATUS[toStatus(row.status)];
    const payload = builders().buildPartialCancelUpdatePayload(order, vendor, new Date().toISOString(), {
      id, lines: checked.lines, reasonId, initiatedBy: byBuyer ? row.bap_id : tenant.subscriber_id,
      state: state.order, fulfillmentState: state.fulfillment, stateSince: (stored.history.at(-1)?.created_at || row.created_at).toISOString(),
    });
    const cancelled = payload.fulfillments.at(-1);
    await saveOrder(conn, row, { ...agreed, items: [...payload.items, ...rest.items], quote: payload.quote, fulfillments: [...agreed.fulfillments, cancelled] });
    return { to: 'part_cancelled', detail: `${id}, reason ${reasonId}`,
      message: { order: applyComplaints(withRealOrder(payload, stored, rest), stored.complaints), message_id: messageId, ...(byBuyer ? {} : { before: agreed, reason: reasonId }) } };
  });
  return !!change;
};

// The buyer app does not take part of an order (NACK 22501). The contract: undo the part cancel and cancel the order.
const cancelWhole = async event => {
  const { before, reason } = event.callback_message;
  if (!before) return;
  let cancel = false;
  await changeOrder(event.ondc_order_id, 'ondc', async ({ row, agreed }, conn) => {
    cancel = canMove(toStatus(row.status), 'cancelled');
    if (!cancel) {
      if (row.status !== 'cancelled') logger.error(`Order ${row.ondc_order_id}: the buyer app refused a part cancel, but the order is ${row.status} and can't be cancelled`);
      return null;
    }
    // A second part cancel may be on top of this one; then the whole order is cancelled as it is now
    if (agreed.fulfillments.length === before.fulfillments.length + 1) await saveOrder(conn, row, before);
    await enqueue({ tenantId: row.tenant_id, kind: 'cancel', ref: row.ondc_order_id, dedupeKey: `${row.ondc_order_id}:22501`,
      params: { id: row.cottkart_order_id }, body: { ondc_cancel_reason_code: reason, requested_by: 'system' } }, conn);
    return null;
  });
  if (!cancel) return;
  runOutboxNow();
  await moveOrder(event.ondc_order_id, 'cancelled', { source: 'ondc', detail: 'the buyer app refused a part cancel [22501]', cancel: { reason_code: reason, cancelled_by: 'vendor' } });
};

module.exports = { cancelId, isPending, isKnown, checkLines, applyPartCancel, cancelWhole };
