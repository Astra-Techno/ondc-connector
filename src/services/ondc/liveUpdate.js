// /update for a live order: returns, part cancels and the buyer app's refund payments
const { isDeepStrictEqual } = require('util');
const { createReturns } = require('./liveReturns');
const { cancelId, isPending, isKnown, checkLines, applyPartCancel } = require('./livePartCancel');
const { cancelAtCottkart, saveBuyerCancel, runOutboxNow } = require('./liveOrder');
const { changeOrder, answerBuyer } = require('./orderEvents');
const { toStatus, canMove } = require('./statusMap');
const { findOrder } = require('./order.service');
const { fromItemId } = require('../cottkart/itemId');
const { SELLER, makeError } = require('../../utils/ondcErrors');
const { ack, nack } = require('../../utils/response');
const logger = require('../../utils/logger');

const DETAILS = '@ondc/org/settlement_details';
const cancelRequest = f => f.tags?.find(t => t.code === 'cancel_request' && t.list?.some(l => l.code === 'item_id'))?.list;

// The buyer cancels some items → an ONDC error, or null
const buyerPartCancel = async (row, fulfillments, context) => {
  const requests = fulfillments.map(cancelRequest);
  const value = (list, code) => list.find(l => l.code === code)?.value;
  const reasonId = String(value(requests[0], 'reason_id') ?? '');
  if (!/^\d{3}$/.test(reasonId)) return makeError(SELLER.INVALID_CANCEL_REASON);
  if (row.status === 'cancelled') return null;
  const lines = requests.map(list => ({ item_id: String(value(list, 'item_id')), qty: Number(value(list, 'item_quantity')) }));
  const id = String(value(requests[0], 'id') ?? fulfillments[0].id ?? cancelId(`${context.transaction_id}:${context.message_id}`)).slice(0, 100);
  if (isKnown(row, id)) {
    return row.on_confirm.order.fulfillments.find(f => f.id === id).type === 'Cancel' ? null : makeError(SELLER.INVALID_REQUEST, 'Cancel id already used');
  }
  const checked = checkLines(row, lines);
  if (checked.problem) return makeError(checked.unknown ? SELLER.ITEM_NOT_FOUND : SELLER.INVALID_REQUEST, checked.problem);
  if (checked.all ? !canMove(toStatus(row.status), 'cancelled') : !isPending(row)) return makeError(SELLER.CANCEL_NOT_POSSIBLE);

  const part = checked.all ? {} : { ondc_cancel_id: id, items: checked.lines.map(l => ({ ...fromItemId(l.id), qty: l.qty })) };
  if (!await cancelAtCottkart(row.tenant_id, row.cottkart_order_id, reasonId, part)) return makeError(SELLER.CANCEL_NOT_POSSIBLE);
  // Everything cancelled: on_cancel, with its own message id because it does not answer an /update
  if (checked.all) await saveBuyerCancel(row.ondc_order_id, row.tenant_id, reasonId, row.bap_id);
  else await applyPartCancel(row.ondc_order_id, { id, lines, reasonId, byBuyer: true, messageId: context.message_id, source: 'ondc' });
  return null;
};

// The buyer app reports what it paid back to the buyer. There is no callback for it; later messages repeat it.
const saveRefundPayments = (orderId, details) => changeOrder(orderId, 'ondc', async ({ row, agreed }, conn) => {
  const known = agreed.payment[DETAILS];
  const added = (Array.isArray(details) ? details : []).filter(d => d?.settlement_counterparty === 'buyer' && !known.some(k => isDeepStrictEqual(k, d)));
  if (!added.length) return null;
  const order = { ...agreed, payment: { ...agreed.payment, [DETAILS]: [...known, ...added] } };
  await conn.query('UPDATE ondc_orders SET on_confirm = ? WHERE id = ?', [JSON.stringify({ ...row.on_confirm, order }), row.id]);
  return null;
});

// → an ONDC error, or null when it was taken
const takeUpdate = async (context, { update_target: target, order }) => {
  if (target === 'payment') {
    await saveRefundPayments(order.id, order.payment?.[DETAILS]);
    return null;
  }
  const fulfillments = Array.isArray(order.fulfillments) ? order.fulfillments.filter(Boolean) : [];
  // Buyer apps use both words for a return
  if (!['item', 'fulfillment'].includes(target) || !fulfillments.length) {
    return makeError(target === 'item' ? SELLER.INVALID_REQUEST : SELLER.FEATURE_NOT_SUPPORTED);
  }
  if (fulfillments.every(f => f.type === 'Return')) {
    const problem = await createReturns(order.id, fulfillments, context);
    return problem && makeError(SELLER.INVALID_RETURN_REQUEST, `Invalid return request: ${problem}`);
  }
  if (fulfillments.every(cancelRequest)) return buyerPartCancel((await findOrder(order.id)).row, fulfillments, context);
  return makeError(SELLER.FEATURE_NOT_SUPPORTED); // logistics by the buyer app (Buyer-Delivery) is not offered
};

// answeredEarly: see liveHandlers.js
const liveUpdate = async (answeredEarly, req, res) => {
  const { context = {}, message = {} } = req.body;
  const orderId = message.order?.id;
  let error;
  try {
    if (await answeredEarly('on_update', orderId, context, res)) return;
    error = await takeUpdate(context, message);
  } catch (e) {
    logger.error(`/update ${orderId} failed, buyer app must retry: ${e.message}`);
    error = makeError(SELLER.INTERNAL_ERROR);
  }
  if (error) {
    logger.warn(`/update ${orderId} (${message.update_target}) refused: ${error.code}`);
    return nack(res, context, error);
  }
  await ack(res, context);
  runOutboxNow();
  await answerBuyer(orderId).catch(e => logger.error(`/update ${orderId}: answer not sent yet: ${e.message}`));
};

module.exports = { liveUpdate };
