// The only values ondc_orders.status may hold, and what ONDC is told for each.
// rank: an order only moves to the same or a higher rank.
const STATUS = {
  created:          { rank: 0, order: 'Created',     fulfillment: 'Pending' }, // on hold in CottKart, the vendor can't see it yet
  confirmed:        { rank: 1, order: 'Accepted',    fulfillment: 'Pending' },
  packed:           { rank: 2, order: 'In-progress', fulfillment: 'Packed' },
  agent_assigned:   { rank: 3, order: 'In-progress', fulfillment: 'Agent-assigned' },
  shipped:          { rank: 4, order: 'In-progress', fulfillment: 'Order-picked-up' },
  in_transit:       { rank: 5, order: 'In-progress', fulfillment: 'In-transit' },
  out_for_delivery: { rank: 6, order: 'In-progress', fulfillment: 'Out-for-delivery' },
  delivery_failed:  { rank: 6, order: 'In-progress', fulfillment: 'Delivery-failed' }, // the courier may try again
  delivered:        { rank: 7, order: 'Completed',   fulfillment: 'Order-delivered' },
  cancelled:        { rank: 8, order: 'Cancelled',   fulfillment: 'Cancelled' },
  rto_initiated:    { rank: 8, order: 'Cancelled',   fulfillment: 'RTO-Initiated' },
  rto_delivered:    { rank: 9, order: 'Cancelled',   fulfillment: 'RTO-Delivered' },
  rto_disposed:     { rank: 9, order: 'Cancelled',   fulfillment: 'RTO-Disposed' },
};

// CottKart order and shipment words that differ from ours
const FROM_COTTKART = new Map(Object.entries({
  on_hold: 'created', payment_confirmed: 'confirmed', processing: 'confirmed', awaiting_fulfillment_assignment: 'confirmed',
  ready_to_ship: 'packed', picked_up: 'shipped', failed: 'delivery_failed',
  vendor_rejected: 'cancelled', returned: 'rto_initiated',
}));
// "Pending" belongs to both created and confirmed; the later one wins, so it means confirmed
const FROM_FULFILLMENT = new Map(Object.entries(STATUS).map(([status, s]) => [s.fulfillment, status]));

// Any spelling we receive or have stored → one of STATUS, or null when unknown
const toStatus = value => {
  if (FROM_FULFILLMENT.has(value)) return FROM_FULFILLMENT.get(value);
  const key = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const status = FROM_COTTKART.get(key) || key;
  return Object.hasOwn(STATUS, status) ? status : null;
};

const canMove = (from, to) => {
  if (from === to) return false;
  if (to === 'cancelled') return STATUS[from].rank < STATUS.shipped.rank;                    // after pickup it is an RTO
  if (to === 'rto_initiated') return STATUS[from].rank >= STATUS.shipped.rank && STATUS[from].rank < STATUS.delivered.rank;
  if (to === 'rto_delivered' || to === 'rto_disposed') return from === 'rto_initiated';
  if (STATUS[from].rank >= STATUS.delivered.rank) return false;                              // finished
  return STATUS[to].rank >= STATUS[from].rank;
};

// Why CottKart cancelled → the ONDC code a seller may use. The meanings are in the code sheet the contract links to.
// Only codes found in the contract or the certified code: 002 item not available (cancellation terms, Pending),
// 998 order confirmation failed. Every other reason is sent as DEFAULT_CANCEL_CODE, with a warning.
const DEFAULT_CANCEL_CODE = '002';
const CANCEL_CODES = new Map([
  ['002', '002'], ['out_of_stock', '002'], ['item_unavailable', '002'], ['stock_unavailable', '002'],
  ['998', '998'], ['hold_expired', '998'],
]);
// → code, or null when the reason is unknown
const cancelCode = reason => CANCEL_CODES.get(String(reason ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')) || null;

// Why an order goes back to the seller. 009-015 are the codes our cancellation terms list for Out-for-delivery;
// 013 is what the certified flow sends.
const DEFAULT_RTO_CODE = '013';
const rtoCode = reason => (/^(009|01[0-5])$/.test(reason) ? String(reason) : null);

// ondc_returns.status → what ONDC is told. The order itself stays delivered.
const RETURN_STATUS = {
  return_initiated: 'Return_Initiated', return_approved: 'Return_Approved', return_rejected: 'Return_Rejected',
  return_picked: 'Return_Picked', return_delivered: 'Return_Delivered', liquidated: 'Liquidated',
};
const REFUNDED = ['return_picked', 'return_delivered', 'liquidated'];
const RETURN_FROM_COTTKART = new Map(Object.entries({
  pending: 'return_initiated', vendor_approved: 'return_approved', admin_approved: 'return_approved',
  vendor_rejected: 'return_rejected', admin_rejected: 'return_rejected', picked_up: 'return_picked',
}));
// CottKart's word → one of RETURN_STATUS, or null. A refund without a pickup means the buyer keeps the goods.
const toReturnStatus = (value, current) => {
  const key = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (key === 'refund_processed') return ['return_picked', 'return_delivered'].includes(current) ? 'return_delivered' : 'liquidated';
  const status = RETURN_FROM_COTTKART.get(key) || key;
  return Object.hasOwn(RETURN_STATUS, status) ? status : null;
};
const NEXT_RETURN = {
  return_initiated: ['return_approved', 'return_rejected', 'return_picked', 'return_delivered', 'liquidated'],
  return_approved: ['return_picked', 'return_delivered', 'liquidated'],
  return_picked: ['return_delivered'],
};
const canMoveReturn = (from, to) => (NEXT_RETURN[from] || []).includes(to);

module.exports = { STATUS, toStatus, canMove, cancelCode, DEFAULT_CANCEL_CODE, rtoCode, DEFAULT_RTO_CODE,
  RETURN_STATUS, REFUNDED, toReturnStatus, canMoveReturn };
