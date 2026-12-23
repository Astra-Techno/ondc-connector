// Returns of a live order. The buyer asks with /update, CottKart (the vendor) decides and reports each step (W8).
const { pool } = require('../../config/database');
const { enqueue, registerOutbox } = require('../cottkart/outbox');
const { permanentError } = require('../cottkart/events');
const { fromItemId } = require('../cottkart/itemId');
const { changeOrder, flushCallbacks, withRealOrder, gpsOf, shopAddress } = require('./orderEvents');
const { splitOrder, wholeOrder, itemLine } = require('./orderParts');
const { REFUNDED, toReturnStatus, canMoveReturn } = require('./statusMap');
const { toMillis } = require('./liveQuote');
const { emitTenantEvent } = require('../tenantWebhooks');
const logger = require('../../utils/logger');

// Loaded when needed: the controller requires this file itself
const builders = () => require('../../controllers/ondc.controller');

// The on_update for one return, with the rest of the order as it is now
const returnMessage = (stored, returnId) => {
  const { order, rest } = splitOrder(wholeOrder(stored));
  const mine = rest.fulfillments.find(f => f.id === returnId);
  const payload = builders().buildReturnOnUpdate(order, mine, mine.state.descriptor.code,
    builders().paymentStatus(order, 'Order-delivered'), { vendor: stored.vendor, updatedAt: new Date().toISOString() });
  if (stored.row.invoice_url) payload.documents = [{ url: stored.row.invoice_url, label: 'Invoice' }];
  return withRealOrder(payload, stored, { ...rest, fulfillments: rest.fulfillments.filter(f => f !== mine) });
};

// A Return fulfillment of /update → what it asks for
const readRequest = fulfillment => {
  const list = fulfillment.tags?.find(t => t.code === 'return_request')?.list;
  const entries = Array.isArray(list) ? list.filter(l => l?.code) : [];
  const value = code => entries.find(l => l.code === code)?.value;
  return {
    id: String(value('id') ?? fulfillment.id ?? ''), itemId: String(value('item_id') ?? ''), qty: Number(value('item_quantity')),
    reason: String(value('reason_id') ?? ''), images: String(value('images') ?? '').split(',').map(s => s.trim()).filter(s => /^https?:\/\//i.test(s)), entries,
  };
};

// Why this return can't be taken, or null
// shortcut: the return terms are today's, not those of the day of the order; keep them with the order if vendors change them often
const problemWith = async (request, { row, returns }, order, conn) => {
  const { id, itemId, qty, reason } = request;
  if (!id || id.length > 100) return 'return id is missing or too long';
  if (!/^\d{3}$/.test(reason)) return 'invalid return reason';
  if (row.status !== 'delivered') return 'the order is not delivered';
  if (row.on_confirm.order.fulfillments.some(f => f.id === id)) return 'return id already used';
  const item = order.items.find(i => i.id === itemId);
  if (!item) return 'the item is not in this order';
  // Refunded returns are out of the order already; open ones still count
  const open = returns.filter(r => r.item_id === itemId && ['return_initiated', 'return_approved'].includes(r.status)).reduce((n, r) => n + r.qty, 0);
  if (!Number.isInteger(qty) || qty < 1 || qty + open > item.quantity.count) return 'invalid return quantity';
  const [[product]] = await conn.query(
    'SELECT is_returnable, return_window FROM products WHERE tenant_id = ? AND external_product_id = ?', [row.tenant_id, `P${fromItemId(itemId)?.product_id}`]);
  const days = Number(/^P(\d+)D$/.exec(product?.return_window || '')?.[1]);
  if (!product?.is_returnable || !days) return 'the item is not returnable';
  const [[{ late }]] = await conn.query('SELECT NOT (delivered_at >= NOW() - INTERVAL ? DAY) OR delivered_at IS NULL AS late FROM ondc_orders WHERE id = ?', [days, row.id]);
  return late ? 'the return window is over' : null;
};

// Takes the Return fulfillments of one /update: all of them, or none. Asking again for a known return changes nothing.
// → null, or why it was refused. CottKart is told through the outbox, so it may be down now.
const createReturns = async (orderId, fulfillments, context) => {
  const requests = fulfillments.map(readRequest);
  let problem = null;
  await changeOrder(orderId, 'ondc', async (stored, conn) => {
    const { row, vendor, agreed, returns } = stored;
    const added = [];
    for (const request of requests) {
      const known = returns.find(r => r.ondc_return_id === request.id);
      if (known && known.item_id === request.itemId && known.qty === request.qty) continue;
      problem = known ? 'return id already used' : await problemWith(request, stored, splitOrder(wholeOrder(stored)).order, conn);
      if (problem) return null;
      const from = agreed.fulfillments.find(f => f.type !== 'Cancel')?.end?.location;
      const fulfillment = {
        id: request.id, type: 'Return', '@ondc/org/provider_name': vendor.business_name,
        start: { location: from && { gps: from.gps, address: from.address } },
        end: { location: { gps: gpsOf(vendor), address: shopAddress(vendor) } },
        tags: [{ code: 'return_request', list: [...request.entries.filter(l => l.code !== 'initiated_by'), { code: 'initiated_by', value: row.bap_id }] }],
      };
      added.push({ tenant_id: row.tenant_id, ondc_order_id: orderId, ondc_return_id: request.id, item_id: request.itemId, qty: request.qty,
        reason_code: request.reason, status: 'return_initiated', fulfillment, images: request.images });
      returns.push(added.at(-1));
    }
    if (!added.length) return null;
    for (const { images, ...r } of added) {
      await conn.query('INSERT INTO ondc_returns SET ?', [{ ...r, fulfillment: JSON.stringify(r.fulfillment) }]);
      await enqueue({ tenantId: row.tenant_id, kind: 'return', ref: orderId, dedupeKey: `${orderId}:${r.ondc_return_id}`,
        params: { id: row.cottkart_order_id },
        body: { ondc_return_id: r.ondc_return_id, items: [{ ...fromItemId(r.item_id), qty: r.qty, reason_code: r.reason_code, images }] } }, conn);
    }
    return { to: 'return_initiated', detail: `return ${added.map(r => r.ondc_return_id).join(', ')}`,
      message: { order: returnMessage(stored, added[0].ondc_return_id), message_id: context.message_id } };
  });
  return problem;
};

// CottKart reports a step of a return → one on_update. at: unix seconds or ISO time of the step.
const moveReturn = async (orderId, returnId, word, { refundAmount = null, reason = null, at = null } = {}) => {
  const change = await changeOrder(orderId, 'cottkart', async (stored, conn) => {
    const r = stored.returns.find(x => x.ondc_return_id === returnId);
    const name = `Order ${orderId}: return ${returnId}`;
    const from = r.status;
    const to = toReturnStatus(word, from);
    if (!to) throw permanentError(`${name}: unknown status "${word}"`);
    if (to === from) return null;
    if (!canMoveReturn(from, to)) {
      if (!canMoveReturn(to, from)) throw permanentError(`${name} is ${from} here but ${to} in CottKart`);
      logger.info(`${name}: ${from} → ${to} ignored, it came late`);
      return null;
    }
    const firstRefund = REFUNDED.includes(to) && !REFUNDED.includes(from);
    if (firstRefund) {
      // The buyer app pays this to the buyer, so it must be CottKart's figure and fit the items
      const amount = Number(refundAmount ?? r.refund_amount);
      const left = Number(itemLine(wholeOrder(stored).quote, r.item_id).price.value);
      if (!(amount > 0 && amount <= left)) throw permanentError(`${name}: ${to} with refund_amount ${refundAmount}, the items are ${left}`);
      r.refund_amount = amount.toFixed(2);
    } else if (REFUNDED.includes(from) && refundAmount !== null && Number(refundAmount) !== Number(r.refund_amount)) {
      logger.error(`${name}: refund_amount ${refundAmount} ignored, the buyer app was already told ${r.refund_amount}`);
    } else if (refundAmount > 0) r.refund_amount = refundAmount;
    const timestamp = new Date(toMillis(at) || Date.now()).toISOString();
    if (to === 'return_picked') r.fulfillment.start.time = { timestamp };
    if (to === 'return_delivered') r.fulfillment.end.time = { timestamp };
    r.status = to;
    await conn.query('UPDATE ondc_returns SET status = ?, refund_amount = ?, fulfillment = ? WHERE id = ?',
      [to, r.refund_amount, JSON.stringify(r.fulfillment), r.id]);
    return { to, detail: `return ${returnId}${reason ? `: ${reason}` : ''}`, message: { order: returnMessage(stored, returnId) },
      returned: firstRefund && { tenantId: r.tenant_id, data: { ondc_order_id: orderId, transaction_id: stored.row.transaction_id, ondc_return_id: returnId,
        item_id: r.item_id, quantity: r.qty, status: to, refund_amount: Number(r.refund_amount) } } };
  });
  if (change?.returned) emitTenantEvent(change.returned.tenantId, 'order.returned', change.returned.data);
  await flushCallbacks(orderId);
};

registerOutbox('return', {
  call: 'B6',
  onDone: async (job, answer) => {
    if (!answer?.return_request_id) throw new Error('CottKart B6: an answer without return_request_id');
    await pool.query('UPDATE ondc_returns SET cottkart_return_id = ? WHERE ondc_order_id = ? AND ondc_return_id = ?',
      [String(answer.return_request_id), job.ondc_ref, job.payload.ondc_return_id]);
  },
  // CottKart looked at it and said no. Any other failure is ours to fix: the buyer's return stays open and the job is dead (alert).
  onDead: async (job, err) => {
    if ([409, 422].includes(err.status)) await moveReturn(job.ondc_ref, job.payload.ondc_return_id, 'return_rejected', { reason: err.message });
  },
});

module.exports = { createReturns, moveReturn };
