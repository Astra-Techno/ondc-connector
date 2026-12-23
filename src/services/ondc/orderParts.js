// The parts of a live order. on_confirm.order is the order as it is now: a part cancel takes its items out of it and
// adds a Cancel fulfillment. Returns (ondc_returns) and complaint refunds (issue_grievances) are added when a message is made.
const { RETURN_STATUS, REFUNDED } = require('./statusMap');
const { buildIgmOrderUpdate } = require('./igmOrderUpdate');

const isSide = f => f.type === 'Cancel' || f.type === 'Return';
const itemLine = (quote, itemId) => quote.breakup.find(b => b['@ondc/org/title_type'] === 'item' && b['@ondc/org/item_id'] === itemId);

// order: what is still on its way to (or with) the buyer, for the certified builders. rest: the cancelled and returned parts.
const splitOrder = order => {
  const side = (order.fulfillments || []).filter(isSide);
  const ids = new Set(side.map(f => f.id));
  const active = i => !ids.has(i.fulfillment_id) && i.quantity?.count > 0;
  return {
    order: { ...order, items: (order.items || []).filter(active), fulfillments: (order.fulfillments || []).filter(f => !isSide(f)) },
    rest: { items: (order.items || []).filter(i => !active(i)), fulfillments: side },
  };
};
const addRest = (payload, rest) => {
  payload.items = [...payload.items, ...rest.items];
  payload.fulfillments = [...payload.fulfillments, ...rest.fulfillments];
  return payload;
};

// The order with its returns. From the refund on (Return_Picked or Liquidated) the items and their money are out of it.
const applyReturns = (order, returns) => {
  if (!returns.length) return order;
  const result = structuredClone(order);
  for (const r of returns) {
    const fulfillment = { ...r.fulfillment, state: { descriptor: { code: RETURN_STATUS[r.status] } } };
    if (REFUNDED.includes(r.status)) {
      const refund = Math.round(r.refund_amount * 100);
      const line = itemLine(result.quote, r.item_id);
      line.price.value = ((Math.round(line.price.value * 100) - refund) / 100).toFixed(2);
      if (line['@ondc/org/item_quantity']) line['@ondc/org/item_quantity'].count -= r.qty;
      result.quote.price.value = ((Math.round(result.quote.price.value * 100) - refund) / 100).toFixed(2);
      splitOrder(result).order.items.find(i => i.id === r.item_id).quantity.count -= r.qty;
      result.items.push({ id: r.item_id, quantity: { count: r.qty }, fulfillment_id: r.ondc_return_id });
      fulfillment.tags = [...fulfillment.tags, { code: 'quote_trail', list: [
        { code: 'type', value: 'item' }, { code: 'id', value: r.item_id },
        { code: 'currency', value: 'INR' }, { code: 'value', value: `-${(refund / 100).toFixed(2)}` }] }];
    }
    result.fulfillments.push(fulfillment);
  }
  return result;
};

// The order with the refunds of complaints that its buyer app was told about. They are not in the stored order or
// total_amount: the settlement counts them from issue_grievances.
const applyComplaints = (order, complaints) => complaints.reduce((result, { issue, selected }) =>
  ({ ...buildIgmOrderUpdate(issue, result, selected, { live: true, told: true }), updated_at: order.updated_at }), order);

// The returns and refunded complaints of a stored order, for wholeOrder
const loadParts = async (row, db) => {
  const [returns] = await db.query('SELECT * FROM ondc_returns WHERE ondc_order_id = ? ORDER BY id', [row.ondc_order_id]);
  const [complaints] = await db.query(
    `SELECT session->'$.issue' AS issue, session->'$.selected' AS selected FROM issue_grievances
     WHERE tenant_id = ? AND order_id = ? AND resolution_action = 'REFUND' AND session->>'$.orderUpdated' = 'true' ORDER BY id`,
    [row.tenant_id, row.ondc_order_id]);
  return { returns, complaints };
};

// The stored order, its returns and its refunded complaints, as one order: the order as it is now
const wholeOrder = ({ row, returns = [], complaints = [] }) =>
  applyComplaints(applyReturns({ ...row.raw_payload.message.order, ...row.on_confirm.order }, returns), complaints);

module.exports = { splitOrder, addRest, wholeOrder, itemLine, loadParts, applyComplaints };
