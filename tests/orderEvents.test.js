const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, confirmLive } = require('./helpers/liveOrder');
const { runInbox } = require('../src/services/cottkart/inbox');
const { moveOrder, retryCallbacks } = require('../src/services/ondc/orderEvents');
const { updateOrderStatus } = require('../src/services/ondc/order.service');
const { cancelCode } = require('../src/services/ondc/statusMap');

const ORDER = { cottkart_order_id: 'ck1', ondc_order_id: 'order-1' };
const INVOICE = 'https://cottkart.example/invoice/1.pdf';
let fake, server, url;
const send = async (event, data, over) => {
  const res = await fake.sendWebhook(url, event, { ...ORDER, ...data }, over);
  assert.equal(res.status, 200);
  await runInbox();
};
const status = value => send('order.status_changed', { status: value });
const shipment = data => send('shipment.event', { shipment_id: 's1', ...data });
const order = async () => (await h.pool.query("SELECT * FROM ondc_orders WHERE ondc_order_id = 'order-1'"))[0][0];
const events = async () => (await h.pool.query("SELECT * FROM ondc_order_events WHERE ondc_order_id = 'order-1' ORDER BY id"))[0];
const callbacks = () => h.sent.map(p => `${p.context.action} ${p.message.order.fulfillments[0].state.descriptor.code}`);
const letTimePass = () => h.pool.query('UPDATE ondc_order_events SET callback_next_at = NOW() - INTERVAL 1 SECOND WHERE callback_next_at IS NOT NULL');

before(async () => {
  if (skip) return;
  fake = await startLive();
  await h.pool.query(`UPDATE vendors SET phone = '+919876500000', email = 'shop@five.example', address = '1 Car Street', city = 'Madurai',
    state = 'Tamil Nadu', pincode = '625001', latitude = 9.9252, longitude = 78.1198 WHERE id = 1`);
  server = require('../server').listen(0);
  url = `http://127.0.0.1:${server.address().port}/webhooks/cottkart`;
});
beforeEach(async () => {
  if (skip) return;
  await clean(fake);
  await confirmLive(h.startApp());
  await h.settle();
  await h.pool.query("UPDATE ondc_orders SET cottkart_order_id = 'ck1'");
  for (const table of ['ondc_order_events', 'cottkart_events']) await h.pool.query(`DELETE FROM ${table}`);
  h.reset();
});
after(async () => { server?.close(); await fake?.close(); await h.pool.end(); });

test('signed event → one on_status; the same event or the same status again → no second one', { skip }, async () => {
  await send('order.status_changed', { status: 'ready_to_ship' }, { event_id: 'e1' });
  await send('order.status_changed', { status: 'ready_to_ship' }, { event_id: 'e1' });
  await status('ready_to_ship');
  await retryCallbacks();
  assert.deepEqual(callbacks(), ['on_status Packed']);
  assert.equal(h.sent[0].message.order.state, 'In-progress');
  assert.notEqual(h.sent[0].context.message_id, 'msg-1');
  assert.equal(h.sent[0].context.transaction_id, 'txn-1');
  assert.deepEqual((await events()).map(e => [e.to_status, e.source, e.callback]), [['packed', 'cottkart', 'sent']]);
});

test('W5 and W7 report the same step: one on_status', { skip }, async () => {
  await status('ready_to_ship');
  await shipment({ status: 'ready_to_ship' });
  await send('invoice.ready', { invoice_url: INVOICE });
  await shipment({ status: 'delivered' });
  await status('delivered');
  assert.deepEqual(callbacks(), ['on_status Packed', 'on_status Order-delivered']);
});

test('on_status carries the real shop, tracking and invoice, and no sample values', { skip }, async () => {
  await shipment({ ondc_order_id: undefined, status: 'pending', awb: 'AWB1', tracking_url: 'https://courier.example/AWB1' });
  await send('invoice.ready', { ondc_order_id: undefined, invoice_url: INVOICE });
  await shipment({ status: 'picked_up', awb: 'AWB1' });
  await shipment({ status: 'in_transit' });
  await shipment({ status: 'delivered' });
  assert.deepEqual(callbacks(), ['on_status Agent-assigned', 'on_status Order-picked-up', 'on_status In-transit', 'on_status Order-delivered']);
  const saved = await order();
  assert.deepEqual([saved.awb, saved.tracking_url, saved.invoice_url], ['AWB1', 'https://courier.example/AWB1', INVOICE]);

  const [assigned, , transit, delivered] = h.sent.map(p => p.message.order);
  assert.equal(assigned.documents, undefined);
  for (const o of [transit, delivered]) assert.deepEqual(o.documents, [{ url: INVOICE, label: 'Invoice' }]);
  const [f] = delivered.fulfillments;
  assert.equal(f.tracking, true);
  assert.ok(f.tags.find(t => t.code === 'tracking').list.some(l => l.value === 'https://courier.example/AWB1'));
  assert.deepEqual(f.start.location, { id: 'l1', gps: '9.925200,78.119800', descriptor: { name: 'Shop Five' },
    address: { locality: '1 Car Street', city: 'Madurai', area_code: '625001', state: 'Tamil Nadu' } });
  assert.deepEqual(f.start.contact, { phone: '9876500000', email: 'shop@five.example' });
  assert.ok(f.start.time.timestamp && f.end.time.timestamp);
  assert.equal(assigned.fulfillments[0].start.time.timestamp, undefined);
  assert.equal(f.end.location.address.area_code, '600001');
  const agreed = saved.on_confirm.order;
  assert.deepEqual([delivered.quote, delivered.tags, delivered.payment['@ondc/org/settlement_details']],
    [agreed.quote, agreed.tags, agreed.payment['@ondc/org/settlement_details']]);
  assert.equal(delivered.state, 'Completed');
});

test('what the shop did not give is left out, not made up', { skip }, async () => {
  const [[before5]] = await h.pool.query('SELECT * FROM vendors WHERE id = 1');
  await h.pool.query('UPDATE vendors SET phone = NULL, email = NULL, address = NULL, city = NULL, state = NULL, pincode = NULL, latitude = NULL, longitude = NULL, gps = NULL WHERE id = 1');
  await status('ready_to_ship');
  await h.pool.query('UPDATE vendors SET ? WHERE id = 1', [before5]);
  const { start } = JSON.parse(JSON.stringify(h.sent[0].message.order.fulfillments[0]));
  assert.deepEqual([start.contact, start.location], [{}, { id: 'l1', descriptor: { name: 'Shop Five' }, address: {} }]);
});

test('skipped states: one callback, for the state the order is in now; going back does nothing', { skip }, async () => {
  await send('invoice.ready', { invoice_url: INVOICE });
  await shipment({ status: 'out_for_delivery' });
  await status('ready_to_ship');
  await shipment({ status: 'failed' });
  await shipment({ status: 'out_for_delivery' });
  assert.deepEqual(callbacks(), ['on_status Out-for-delivery', 'on_status Delivery-failed', 'on_status Out-for-delivery']);
});

test('no invoice at pickup: the callbacks wait, in order, until it is there', { skip }, async () => {
  await shipment({ status: 'picked_up' });
  await shipment({ status: 'in_transit' });
  assert.deepEqual(callbacks(), []);
  assert.equal((await order()).status, 'in_transit');
  for (let i = 0; i < 8; i++) { await letTimePass(); await retryCallbacks(); } // longer than the retry limit
  assert.deepEqual((await events()).map(e => [e.callback, e.callback_error]), [['pending', 'waiting for the invoice'], ['pending', null]]);
  await send('invoice.ready', { invoice_url: INVOICE });
  assert.deepEqual(callbacks(), ['on_status Order-picked-up', 'on_status In-transit']);
});

test('no invoice event: the invoice is looked up in CottKart', { skip }, async () => {
  fake.next('B3', { body: { status: 'shipped', invoice_url: INVOICE } });
  await shipment({ status: 'picked_up' });
  assert.equal(h.sent[0].message.order.documents[0].url, INVOICE);
  assert.equal((await order()).invoice_url, INVOICE);
});

test('cancel → one on_cancel with the reason; an unknown reason gets the default', { skip }, async () => {
  await status('ready_to_ship');
  await send('order.cancelled', { cancelled_by: 'vendor', reason: 'out_of_stock' });
  await send('order.cancelled', { cancelled_by: 'vendor', reason: 'out_of_stock' });
  await status('cancelled');
  assert.deepEqual(callbacks(), ['on_status Packed', 'on_cancel Cancelled']);
  const o = h.sent[1].message.order;
  assert.equal(o.state, 'Cancelled');
  assert.deepEqual(o.cancellation, { cancelled_by: 'seller.example', reason: { id: '002' } });
  const tags = Object.fromEntries(o.fulfillments[0].tags.map(t => [t.code, Object.fromEntries(t.list.map(l => [l.code, l.value]))]));
  assert.deepEqual(tags.cancel_request, { reason_id: '002', initiated_by: 'seller.example' });
  assert.equal(tags.precancel_state.fulfillment_state, 'Packed');
  assert.equal(o.fulfillments[0].start.location.address.city, 'Madurai');
  assert.deepEqual(o.quote.breakup.filter(b => b['@ondc/org/title_type'] === 'item').map(b => b.price.value), ['0.00']);
  const saved = await order();
  assert.deepEqual([saved.status, saved.cancel_reason_code, saved.cancelled_by], ['cancelled', '002', 'vendor']);
  assert.deepEqual([cancelCode('Out of stock'), cancelCode('hold_expired'), cancelCode('001'), cancelCode('bad mood'), cancelCode()], ['002', '998', null, null, null]);
});

test('moveOrder with a buyer cancel keeps the buyer reason and id', { skip }, async () => {
  await moveOrder('order-1', 'cancelled', { source: 'sweep', cancel: { reason_code: '006', cancelled_by: 'buyer' } });
  assert.deepEqual(h.sent[0].message.order.cancellation, { cancelled_by: 'buyer.example', reason: { id: '006' } });
});

test('a NACK is recorded and not repeated; the next status is still sent', { skip }, async () => {
  h.setBuyerAnswer(() => ({ message: { ack: { status: 'NACK' } }, error: { code: '22501' } }));
  await status('ready_to_ship');
  h.setBuyerAnswer(() => ({ message: { ack: { status: 'ACK' } } }));
  await letTimePass();
  await retryCallbacks();
  await shipment({ status: 'pending', awb: 'A' });
  assert.deepEqual(callbacks(), ['on_status Packed', 'on_status Agent-assigned']);
  assert.deepEqual((await events()).map(e => [e.callback, e.callback_error]), [['nacked', 'NACK 22501'], ['sent', null]]);
});

test('no answer: retried with the same message id, later states wait, given up after 6 attempts', { skip }, async () => {
  h.setBuyerAnswer(() => { throw new Error('timeout'); });
  await status('ready_to_ship');
  await shipment({ status: 'pending', awb: 'A' });
  assert.deepEqual(callbacks(), ['on_status Packed']);
  await retryCallbacks(); // not due yet
  assert.equal(h.sent.length, 1);
  h.setBuyerAnswer(() => ({ message: { ack: { status: 'ACK' } } }));
  await letTimePass();
  await retryCallbacks();
  assert.deepEqual(callbacks(), ['on_status Packed', 'on_status Packed', 'on_status Agent-assigned']);
  assert.equal(h.sent[0].context.message_id, h.sent[1].context.message_id);
  assert.notEqual(h.sent[1].context.message_id, h.sent[2].context.message_id);

  await h.pool.query("UPDATE ondc_order_events SET callback = 'pending', callback_attempts = 5, callback_next_at = NULL WHERE to_status = 'agent_assigned'");
  h.setBuyerAnswer(() => { throw new Error('timeout'); });
  await retryCallbacks();
  assert.equal((await events())[1].callback, 'failed');
});

test('a crash between the status change and the callback: the retry job sends it once', { skip }, async () => {
  await updateOrderStatus('order-1', 'packed', { source: 'cottkart', callback: true }); // and here the server stops
  assert.equal(h.sent.length, 0);
  await Promise.all([retryCallbacks(), retryCallbacks()]);
  await status('ready_to_ship'); // CottKart's event is handled again after the restart
  assert.deepEqual(callbacks(), ['on_status Packed']);
});

test('certification orders are never moved, unknown orders are retried', { skip }, async () => {
  await h.pool.query('UPDATE ondc_orders SET is_test = 1');
  await assert.rejects(moveOrder('order-1', 'packed'), /certification order/);
  await status('ready_to_ship');
  assert.equal((await order()).status, 'confirmed');
  const [[event]] = await h.pool.query('SELECT status, last_error FROM cottkart_events');
  assert.deepEqual([event.status, h.sent.length], ['failed', 0]);
  assert.equal((await moveOrder('nope', 'packed')).found, false);
});

test('an invoice that never comes does not hold back a return to the shop', { skip }, async () => {
  await shipment({ status: 'picked_up' });
  await shipment({ status: 'returned' });
  assert.deepEqual(h.sent.map(p => p.context.action), ['on_cancel']);
  assert.deepEqual((await events()).map(e => [e.to_status, e.callback]), [['shipped', 'skipped'], ['rto_initiated', 'sent']]);
});
