// After the sale: returns, part cancels, orders that go back to the shop, and callbacks that survive a crash
const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, confirmLive, calls, orderRow } = require('./helpers/liveOrder');
const { runInbox } = require('../src/services/cottkart/inbox');
const { runOutbox } = require('../src/services/cottkart/outbox');
const { retryCallbacks } = require('../src/services/ondc/orderEvents');
const { updateOrderStatus } = require('../src/services/ondc/order.service');

const INVOICE = 'https://cottkart.example/invoice/1.pdf';
const SAMPLES = /9999999999|buyer@example\.com|support@store\.in|12\.9716|12\.914082|Bengaluru|Karnataka|560001|placeholder|1234567890|ICIC0001234|CottKart Pvt|AAACN0000A|detailed description|Buyer Address|buyer_loc/;
let app, fake, server, url;

before(async () => {
  if (skip) return;
  fake = await startLive();
  await h.pool.query("UPDATE products SET is_returnable = 1, return_window = 'P7D'");
  server = require('../server').listen(0);
  url = `http://127.0.0.1:${server.address().port}/webhooks/cottkart`;
});
beforeEach(async () => { if (!skip) await confirm(); });
after(async () => { server?.close(); await fake?.close(); await h.pool.end(); });

const end = { person: { name: 'Asha' }, contact: { phone: '9000000000' },
  location: { gps: '13.080000,80.270000', address: { locality: 'Anna Salai', city: 'Chennai', state: 'Tamil Nadu', area_code: '600001' } } };
// 2 x 100 + 3 x 20 + 40 delivery
const TWO_ITEMS = { items: [{ id: 'P5', quantity: { count: 2 }, fulfillment_id: 'f1' }, { id: 'P6', quantity: { count: 3 }, fulfillment_id: 'f1' }],
  fulfillments: [{ id: 'f1', type: 'Delivery', end }], quote: { price: { currency: 'INR', value: '300.00' }, breakup: [] } };
const confirm = async (over = {}) => {
  await clean(fake);
  await h.pool.query('DELETE FROM cottkart_events');
  app = h.startApp();
  assert.equal((await confirmLive(app, { ...TWO_ITEMS, ...over })).message.ack.status, 'ACK');
  h.reset(); fake.calls.length = 0;
};
const deliver = async () => {
  await h.pool.query('UPDATE ondc_orders SET invoice_url = ?', [INVOICE]);
  for (const s of ['shipped', 'delivered']) await updateOrderStatus('order-1', s, { source: 'cottkart' });
};
const send = async (event, data, over) => {
  assert.equal((await fake.sendWebhook(url, event, data, over)).status, 200);
  await runInbox();
};
const returned = (data, over) => send('return.status_changed', { ondc_return_id: 'R1', return_request_id: 'R1000-R1', ...data }, over);
const cancelled = (data, over) => send('order.cancelled', { ondc_order_id: 'order-1', cancelled_by: 'vendor', reason: 'out_of_stock', ...data }, over);
const shipment = status => send('shipment.event', { ondc_order_id: 'order-1', shipment_id: 's1', status });
const tag = (code, values) => ({ code, list: Object.entries(values).map(([code, value]) => ({ code, value })) });
const returnOf = (over = {}) => ({ type: 'Return', tags: [tag('return_request', { id: 'R1', item_id: 'P5', item_quantity: '1', reason_id: '003',
  reason_desc: 'Broken jar', images: 'https://img.example/1.png,https://img.example/2.png', ttl_approval: 'PT24H', ttl_reverseqc: 'P3D', ...over })] });
const cancelOf = (over = {}) => ({ type: 'Cancel', tags: [tag('cancel_request', { id: 'C9', item_id: 'P6', item_quantity: '2', reason_id: '006', ...over })] });
const update = (fulfillments, { target = 'item', ctx = {} } = {}) => h.call(app.handleUpdate,
  { update_target: target, order: { id: 'order-1', fulfillments } }, h.context({ message_id: 'upd-1', ...ctx }));
const status = async () => { h.reset(); await h.call(app.handleStatus, { order_id: 'order-1' }); return h.sent.at(-1).message.order; };
const errorOf = answer => answer.message.error?.code;
const tagsOf = f => f.tags.map(t => [t.code, Object.fromEntries(t.list.map(l => [l.code, l.value]))]);
const tagOf = (f, code) => tagsOf(f).find(([c]) => c === code)?.[1];
const side = (o, type) => o.fulfillments.filter(f => f.type === type);
const line = (o, id) => o.quote.breakup.find(b => b['@ondc/org/title_type'] === 'item' && b['@ondc/org/item_id'] === id);
const actions = () => h.sent.map(p => p.context.action);
const returns = async () => (await h.pool.query('SELECT * FROM ondc_returns ORDER BY id'))[0];
const dead = async () => (await h.pool.query("SELECT last_error FROM cottkart_events WHERE status = 'dead'"))[0].map(r => r.last_error);
const later = async () => { await h.pool.query('UPDATE ondc_order_events SET callback_next_at = NULL'); await retryCallbacks(); };
// The total is the sum of the lines, and every item is accounted for
const checkSums = o => {
  assert.equal(Number(o.quote.price.value), o.quote.breakup.reduce((n, b) => n + Number(b.price.value), 0));
  for (const [id, count] of [['P5', 2], ['P6', 3]]) assert.equal(o.items.filter(i => i.id === id).reduce((n, i) => n + i.quantity.count, 0), count, id);
};

// ─── Returns ───

test('return: stored, sent to CottKart, one on_update Return_Initiated; the same /update again changes nothing', { skip }, async () => {
  await deliver();
  h.reset();
  assert.equal((await update([returnOf()])).message.ack.status, 'ACK');
  assert.equal((await update([returnOf()])).message.ack.status, 'ACK');
  await Promise.all([update([returnOf()]), update([returnOf()])]);
  assert.deepEqual(calls(fake, 'B6').map(c => c.body), [{ ondc_return_id: 'R1', items: [
    { product_id: '5', variant_id: null, qty: 1, reason_code: '003', images: ['https://img.example/1.png', 'https://img.example/2.png'] }] }]);
  const rows = await returns();
  assert.deepEqual(rows.map(r => [r.ondc_return_id, r.item_id, r.qty, r.status, r.cottkart_return_id]), [['R1', 'P5', 1, 'return_initiated', 'R1000-R1']]);

  assert.deepEqual(actions(), ['on_update']);
  assert.equal(h.sent[0].context.message_id, 'upd-1');
  const o = h.sent[0].message.order;
  assert.equal(o.state, 'Completed');
  const agreed = (await orderRow()).on_confirm.order;
  assert.deepEqual([o.quote, o.payment, o.tags], [agreed.quote, agreed.payment, agreed.tags]);
  assert.deepEqual(o.documents, [{ url: INVOICE, label: 'Invoice' }]);
  const [f] = side(o, 'Return');
  assert.deepEqual([f.id, f.state.descriptor.code, f['@ondc/org/provider_name']], ['R1', 'Return_Initiated', 'Shop Five']);
  assert.equal(f.start.location.address.locality, 'Anna Salai');
  assert.equal(f.end.location.gps, '13.050000,80.250000');
  assert.equal(tagOf(f, 'return_request').reason_desc, 'Broken jar');
  assert.equal(tagOf(f, 'return_request').initiated_by, 'buyer.example');
  assert.doesNotMatch(JSON.stringify(h.sent), SAMPLES);
});

test('a live return is never approved by itself', { skip }, async () => {
  await deliver();
  h.reset();
  await update([returnOf()]);
  await h.call(app.handleUpdate, { update_target: 'payment', order: { id: 'order-1', payment: {} } });
  await new Promise(r => setTimeout(r, 2500)); // the certification code approves after 2 s
  assert.deepEqual(actions(), ['on_update']);
  assert.equal((await returns())[0].status, 'return_initiated');
});

test('approved, picked, refunded: one on_update each, the refund in quote and quote_trail', { skip }, async () => {
  await h.pool.query('DELETE FROM webhooks');
  await h.pool.query("INSERT INTO webhooks (tenant_id, url, event, is_active) VALUES (1, 'http://127.0.0.1:1/x', 'order.returned', 1)");
  await deliver();
  await update([returnOf()]);
  h.reset();
  await returned({ status: 'vendor_approved' }, { event_id: 'w8' });
  await returned({ status: 'vendor_approved' }, { event_id: 'w8' });
  await returned({ status: 'admin_approved' });
  await returned({ status: 'picked_up', refund_amount: 90 });
  await returned({ status: 'refund_processed', refund_amount: 90 });
  await returned({ status: 'vendor_approved' }); // late
  assert.deepEqual(h.sent.map(p => side(p.message.order, 'Return')[0].state.descriptor.code), ['Return_Approved', 'Return_Picked', 'Return_Delivered']);
  assert.equal(new Set(h.sent.map(p => p.context.message_id)).size, 3);
  const [approved, picked, done] = h.sent.map(p => p.message.order);
  assert.equal(approved.quote.price.value, '300.00');
  assert.equal(tagOf(side(approved, 'Return')[0], 'quote_trail'), undefined);
  for (const o of [picked, done]) {
    assert.equal(o.quote.price.value, '210.00');
    assert.deepEqual([line(o, 'P5').price.value, line(o, 'P5')['@ondc/org/item_quantity'].count], ['110.00', 1]);
    assert.deepEqual(tagsOf(side(o, 'Return')[0]).filter(([c]) => c === 'quote_trail').map(([, v]) => v), [{ type: 'item', id: 'P5', currency: 'INR', value: '-90.00' }]);
    assert.deepEqual(o.items.filter(i => i.id === 'P5').map(i => [i.fulfillment_id, i.quantity.count]), [['f1', 1], ['R1', 1]]);
    checkSums(o);
  }
  assert.ok(side(picked, 'Return')[0].start.time.timestamp);
  assert.ok(side(done, 'Return')[0].end.time.timestamp);
  assert.doesNotMatch(JSON.stringify(h.sent), SAMPLES);
  await h.settle();
  const [logs] = await h.pool.query("SELECT payload FROM webhook_logs WHERE event = 'order.returned'");
  assert.deepEqual(logs.map(l => [l.payload.order.ondc_return_id, l.payload.order.refund_amount]), [['R1', 90]]);
  assert.deepEqual(await dead(), []);
});

test('rejected, and refunded without a pickup', { skip }, async () => {
  await deliver();
  h.reset();
  await update([returnOf(), returnOf({ id: 'R2', item_id: 'P6', item_quantity: '3' })]);
  assert.equal((await returns()).length, 2);
  assert.deepEqual(side(h.sent[0].message.order, 'Return').map(f => f.id).sort(), ['R1', 'R2']);
  h.reset();
  await returned({ status: 'vendor_rejected', reason: 'used' });
  await returned({ ondc_return_id: 'R2', return_request_id: 'R1000-R2', status: 'refund_processed', refund_amount: 60 });
  const states = h.sent.map(p => Object.fromEntries(side(p.message.order, 'Return').map(f => [f.id, f.state.descriptor.code])));
  assert.deepEqual(states, [{ R1: 'Return_Rejected', R2: 'Return_Initiated' }, { R1: 'Return_Rejected', R2: 'Liquidated' }]);
  checkSums(h.sent[1].message.order);
  await returned({ status: 'admin_approved' }); // Return_Rejected is final for the buyer app
  assert.equal(h.sent.length, 2);
  assert.match((await dead())[0], /return_rejected here but return_approved/);
});

test('/status shows the stored return, also after a restart', { skip }, async () => {
  await deliver();
  await update([returnOf()]);
  app = h.startApp();
  assert.equal(side(await status(), 'Return')[0].state.descriptor.code, 'Return_Initiated');
  await returned({ status: 'picked_up', refund_amount: 100 });
  const o = await status();
  assert.deepEqual([o.state, o.fulfillments[0].state.descriptor.code, side(o, 'Return')[0].state.descriptor.code], ['Completed', 'Order-delivered', 'Return_Picked']);
  assert.equal(o.quote.price.value, '200.00');
  checkSums(o);
});

test('a refund that is missing or higher than the items is not sent to the buyer app', { skip }, async () => {
  await deliver();
  await update([returnOf()]);
  h.reset();
  for (const refund_amount of [undefined, 0, -5, 'x', 200.01]) await returned({ status: 'picked_up', refund_amount });
  assert.equal(h.sent.length, 0);
  assert.equal((await dead()).length, 5);
  assert.equal((await returns())[0].status, 'return_initiated');
});

test('returns that are not allowed: 30005, nothing stored', { skip }, async () => {
  const refused = async (why, ...args) => {
    const answer = await update(...args);
    assert.equal(errorOf(answer), '30005', why);
    assert.match(answer.message.error.message, new RegExp(why));
  };
  await refused('not delivered', [returnOf()]);
  await deliver();
  h.reset();
  await refused('not in this order', [returnOf({ item_id: 'P9' })]);
  for (const item_quantity of ['3', '0', '1.5', '', 'x']) await refused('quantity', [returnOf({ item_quantity })]);
  await refused('quantity', [returnOf({ item_quantity: '2' }), returnOf({ id: 'R2' })]); // together too many
  await refused('reason', [returnOf({ reason_id: undefined })]);
  await refused('id is missing', [returnOf({ id: undefined })]);
  await refused('already used', [returnOf({ id: 'f1' })]);
  await h.pool.query("UPDATE products SET is_returnable = 0 WHERE external_product_id = 'P5'");
  await refused('not returnable', [returnOf()]);
  await h.pool.query('UPDATE products SET is_returnable = 1');
  await h.pool.query('UPDATE ondc_orders SET delivered_at = NOW() - INTERVAL 169 HOUR');
  await refused('window', [returnOf()]);
  assert.deepEqual([await returns(), h.sent, fake.calls], [[], [], []]);
  await h.pool.query('UPDATE ondc_orders SET delivered_at = NOW() - INTERVAL 167 HOUR');
  assert.equal((await update([returnOf({ item_quantity: '2' })])).message.ack.status, 'ACK');
  await refused('quantity', [returnOf({ id: 'R2' })]);
  await refused('already used', [returnOf()]); // the same id for another quantity
  assert.equal((await returns()).length, 1);
});

test('CottKart is down: the return stands and is sent later; a W8 that is faster than B6 finds it', { skip }, async () => {
  await deliver();
  h.reset();
  fake.next('B6', { status: 500 });
  assert.equal((await update([returnOf()])).message.ack.status, 'ACK');
  assert.deepEqual(actions(), ['on_update']);
  assert.equal((await returns())[0].cottkart_return_id, null);
  await returned({ status: 'vendor_approved' });
  assert.equal((await returns())[0].status, 'return_approved');
  await h.pool.query('UPDATE cottkart_outbox SET next_attempt_at = NOW() - INTERVAL 1 SECOND');
  await runOutbox();
  assert.equal((await returns())[0].cottkart_return_id, 'R1000-R1');
  assert.equal(calls(fake, 'B6').length, 2);
});

test('CottKart refuses the return: the buyer app gets Return_Rejected', { skip }, async () => {
  await deliver();
  h.reset();
  fake.next('B6', { status: 422, body: { error: { code: 'NOT_RETURNABLE', message: 'no' } } });
  await update([returnOf()]);
  await h.settle();
  assert.deepEqual(h.sent.map(p => side(p.message.order, 'Return')[0].state.descriptor.code), ['Return_Initiated', 'Return_Rejected']);
});

test('unknown return, unknown status, return of another tenant', { skip }, async () => {
  await deliver();
  await update([returnOf()]);
  h.reset();
  await returned({ ondc_return_id: 'nope', return_request_id: 'nope', status: 'vendor_approved' });
  await returned({ status: 'on_the_moon' });
  await h.pool.query('UPDATE ondc_returns SET tenant_id = 2');
  await returned({ status: 'vendor_approved' });
  assert.equal(h.sent.length, 0);
  const [rows] = await h.pool.query('SELECT status FROM cottkart_events ORDER BY id');
  assert.deepEqual(rows.map(r => r.status), ['failed', 'dead', 'failed']);
});

// ─── Part cancels ───

test('W6 with items: one on_update with what is left; later messages use the smaller order', { skip }, async () => {
  const data = { items: [{ product_id: 6, variant_id: null, qty: 2 }] };
  await cancelled(data, { event_id: 'p1' });
  await h.pool.query("UPDATE cottkart_events SET status = 'received', attempts = 0"); // stopped before it was marked done
  await runInbox();
  assert.deepEqual(actions(), ['on_update']);
  const o = h.sent[0].message.order;
  assert.deepEqual([o.state, o.fulfillments[0].state.descriptor.code, o.quote.price.value], ['Accepted', 'Pending', '260.00']);
  const [c] = side(o, 'Cancel');
  assert.deepEqual(tagsOf(c), [['cancel_request', { reason_id: '002', initiated_by: 'seller.example' }], ['quote_trail', { type: 'item', id: 'P6', currency: 'INR', value: '-40.00' }]]);
  assert.deepEqual(o.items.filter(i => i.id === 'P6').map(i => [i.fulfillment_id, i.quantity.count]), [['f1', 1], [c.id, 2]]);
  assert.deepEqual([line(o, 'P6').price.value, line(o, 'P6')['@ondc/org/item_quantity'].count], ['20.00', 1]);
  const row = await orderRow();
  assert.deepEqual([Number(row.total_amount), row.items.map(i => [i.id, i.quantity.count]), row.status], [260, [['P6', 1], ['P5', 2]], 'confirmed']);

  await cancelled({ items: [{ product_id: 6, qty: 1 }] });
  await send('order.status_changed', { ondc_order_id: 'order-1', status: 'ready_to_ship' });
  const packed = h.sent.at(-1);
  assert.equal(packed.context.action, 'on_status');
  assert.deepEqual([packed.message.order.quote.price.value, packed.message.order.fulfillments.map(f => `${f.type} ${f.state.descriptor.code}`)],
    ['240.00', ['Delivery Packed', 'Cancel Cancelled', 'Cancel Cancelled']]);
  for (const p of h.sent) { checkSums(p.message.order); assert.deepEqual(p.message.order.payment, row.on_confirm.order.payment); }
  checkSums(await status());
  await h.call(app.handleCancel, { order_id: 'order-1', cancellation_reason_id: '006' });
  const full = h.sent.at(-1).message.order;
  assert.equal(full.quote.price.value, '40.00');
  checkSums(full);
  assert.doesNotMatch(JSON.stringify(h.sent), SAMPLES);
  assert.deepEqual(await dead(), []);
});

test('a return after a part cancel counts from what is left', { skip }, async () => {
  await cancelled({ items: [{ product_id: 5, qty: 1 }] });
  await deliver();
  assert.equal(errorOf(await update([returnOf({ item_quantity: '2' })])), '30005');
  await update([returnOf()]);
  await returned({ status: 'refund_processed', refund_amount: 100 });
  const o = h.sent.at(-1).message.order;
  assert.equal(o.quote.price.value, '100.00');
  checkSums(o);
});

test('W6 with every item is a full cancel; part cancel after Pending or of unknown items is refused', { skip }, async () => {
  await cancelled({ items: [{ product_id: 9, qty: 1 }] });
  await cancelled({ items: [{ product_id: 6, qty: 4 }] });
  await updateOrderStatus('order-1', 'packed');
  await cancelled({ items: [{ product_id: 6, qty: 1 }] });
  assert.equal(h.sent.length, 0);
  assert.equal((await dead()).length, 3);
  await cancelled({ items: [{ product_id: 5, qty: 2 }, { product_id: 6, qty: 3 }] });
  assert.deepEqual(actions(), ['on_cancel']);
  assert.equal((await orderRow()).status, 'cancelled');
});

test('the buyer app refuses a part order (22501): the part cancel is undone and the whole order cancelled', { skip }, async () => {
  h.setBuyerAnswer(p => (p.context.action === 'on_update' ? { message: { ack: { status: 'NACK' } }, error: { code: '22501' } } : { message: { ack: { status: 'ACK' } } }));
  await cancelled({ items: [{ product_id: 6, qty: 1 }] });
  await h.settle();
  await later();
  assert.deepEqual(actions(), ['on_update', 'on_cancel']);
  const o = h.sent[1].message.order;
  assert.deepEqual(side(o, 'Cancel').length, 1);
  assert.equal(o.quote.price.value, '40.00');
  checkSums(o);
  assert.deepEqual(calls(fake, 'B5').map(c => c.body), [{ ondc_cancel_reason_code: '002', requested_by: 'system' }]);
  assert.equal((await orderRow()).status, 'cancelled');
});

test('buyer part cancel: CottKart first, then ACK and on_update; the repeat and the W6 echo change nothing', { skip }, async () => {
  assert.equal((await update([cancelOf()])).message.ack.status, 'ACK');
  assert.deepEqual(calls(fake, 'B5').map(c => c.body), [{ ondc_cancel_reason_code: '006', requested_by: 'buyer', ondc_cancel_id: 'C9', items: [{ product_id: '6', variant_id: null, qty: 2 }] }]);
  assert.equal((await update([cancelOf()])).message.ack.status, 'ACK');
  await cancelled({ cancelled_by: 'buyer', reason: '006', ondc_cancel_id: 'C9', items: [{ product_id: 6, qty: 2 }] });
  assert.deepEqual(actions(), ['on_update']);
  assert.equal(calls(fake, 'B5').length, 1);
  assert.equal(h.sent[0].context.message_id, 'upd-1');
  const o = h.sent[0].message.order;
  assert.deepEqual(tagOf(side(o, 'Cancel')[0], 'cancel_request'), { reason_id: '006', initiated_by: 'buyer.example' });
  assert.equal(o.quote.price.value, '260.00');
  checkSums(o);
});

test('buyer part cancel: refused 50001, no answer 31001, bad request; the order stays whole', { skip }, async () => {
  fake.next('B5', { body: { accepted: false, refund_amount: 0 } });
  assert.equal(errorOf(await update([cancelOf()])), '50001');
  fake.next('B5', { status: 500 });
  assert.equal(errorOf(await update([cancelOf()])), '31001');
  fake.calls.length = 0;
  assert.equal(errorOf(await update([cancelOf({ item_id: 'P9' })])), '30004');
  assert.equal(errorOf(await update([cancelOf({ item_quantity: '4' })])), '30000');
  assert.equal(errorOf(await update([cancelOf({ reason_id: undefined })])), '30012');
  await updateOrderStatus('order-1', 'packed');
  assert.equal(errorOf(await update([cancelOf()])), '50001');
  assert.equal(fake.calls.length, 0);
  assert.equal(h.sent.length, 0);
  assert.equal((await orderRow()).on_confirm.order.quote.price.value, '300.00');
});

test('the buyer cancels every item with /update: one full cancel', { skip }, async () => {
  const all = [cancelOf({ item_quantity: '3' }), cancelOf({ id: 'C10', item_id: 'P5' })];
  assert.equal((await update(all)).message.ack.status, 'ACK');
  assert.equal((await update(all)).message.ack.status, 'ACK');
  assert.deepEqual(calls(fake, 'B5').map(c => c.body), [{ ondc_cancel_reason_code: '006', requested_by: 'buyer' }]);
  assert.deepEqual(actions(), ['on_cancel']);
  assert.deepEqual(h.sent[0].message.order.cancellation, { cancelled_by: 'buyer.example', reason: { id: '006' } });
});

// ─── Other /update targets ───

test('refund payments of the buyer app are kept and repeated, others are not; no callback', { skip }, async () => {
  const refund = { settlement_counterparty: 'buyer', settlement_phase: 'refund', settlement_type: 'upi', settlement_amount: '170.00', settlement_timestamp: '2026-12-16T00:00:00.000Z' };
  const pay = details => h.call(app.handleUpdate, { update_target: 'payment', order: { id: 'order-1', payment: { '@ondc/org/settlement_details': details } } });
  for (let i = 0; i < 2; i++) assert.equal((await pay([refund, { settlement_counterparty: 'seller-app', settlement_bank_account_no: '666' }])).message.ack.status, 'ACK');
  assert.equal(h.sent.length, 0);
  const details = (await status()).payment['@ondc/org/settlement_details'];
  assert.deepEqual(details.map(d => d.settlement_counterparty), ['seller-app', 'buyer']);
  assert.equal(details[0].settlement_bank_account_no, '111');
});

test('targets we do not offer: 40001, no callback', { skip }, async () => {
  assert.equal(errorOf(await update([{ id: 'f1', tags: [tag('update_state', { state: 'Order-picked-up' })] }], { target: 'fulfillment' })), '40001');
  assert.equal(errorOf(await update([], { target: 'billing' })), '40001');
  assert.equal(h.sent.length, 0);
});

// ─── Back to the shop (RTO) ───

test('shipment returned: on_cancel RTO-Initiated, then on_status RTO-Delivered, from stored data only', { skip }, async () => {
  await cancelled({ items: [{ product_id: 6, qty: 1 }] });
  await send('invoice.ready', { ondc_order_id: 'order-1', invoice_url: INVOICE });
  for (const s of ['picked_up', 'out_for_delivery', 'failed', 'returned', 'returned', 'rto_delivered', 'rto_delivered']) await shipment(s);
  assert.deepEqual(actions(), ['on_update', 'on_status', 'on_status', 'on_status', 'on_cancel', 'on_status']);
  const [started, ended] = h.sent.slice(-2).map(p => p.message.order);
  assert.deepEqual(started.cancellation, { cancelled_by: 'seller.example', reason: { id: '013' } });
  for (const [o, state] of [[started, 'RTO-Initiated'], [ended, 'RTO-Delivered']]) {
    assert.deepEqual(o.fulfillments.map(f => `${f.type} ${f.state.descriptor.code}`), ['Delivery Cancelled', `RTO ${state}`, 'Cancel Cancelled']);
    assert.equal(o.state, 'Cancelled');
    const [delivery, rto] = o.fulfillments;
    assert.deepEqual(tagOf(delivery, 'cancel_request'), { retry_count: '1', rto_id: rto.id, reason_id: '013', initiated_by: 'seller.example' });
    assert.equal(tagOf(delivery, 'precancel_state').fulfillment_state, 'Delivery-failed');
    assert.deepEqual([rto.start.location, rto.start.contact], [end.location, end.contact]);
    assert.deepEqual([rto.end.location.gps, rto.end.location.address.city, rto.end.contact.phone], ['13.050000,80.250000', 'Chennai', '9000000005']);
    assert.deepEqual(o.items.filter(i => i.fulfillment_id === rto.id).map(i => [i.id, i.quantity.count]), [['P6', 2], ['P5', 2]]);
    checkSums(o);
  }
  assert.equal(started.fulfillments[1].end.time, undefined);
  assert.ok(ended.fulfillments[1].end.time.timestamp);
  assert.doesNotMatch(JSON.stringify(h.sent), SAMPLES);
  const now = await status();
  assert.equal(now.fulfillments[1].state.descriptor.code, 'RTO-Delivered');
  assert.doesNotMatch(JSON.stringify(now), SAMPLES);
});

test('what the buyer app did not give is left out of the RTO, not made up', { skip }, async () => {
  await confirm({ fulfillments: [{ id: 'f1', type: 'Delivery', end: { location: { gps: '13.08,80.27', address: { area_code: '600001' } } } }] });
  await updateOrderStatus('order-1', 'shipped');
  h.reset();
  await shipment('rto_disposed'); // only the end was reported
  assert.deepEqual(h.sent.map(p => `${p.context.action} ${p.message.order.fulfillments[1].state.descriptor.code}`), ['on_cancel RTO-Initiated', 'on_status RTO-Disposed']);
  assert.deepEqual(h.sent[1].message.order.fulfillments[1].start.location, { gps: '13.08,80.27', address: { area_code: '600001' } });
  assert.doesNotMatch(JSON.stringify(h.sent), SAMPLES);
});

test('a cancel after pickup goes back to the shop with its reason', { skip }, async () => {
  await updateOrderStatus('order-1', 'shipped');
  h.reset();
  await cancelled({ cancelled_by: 'courier', reason: '011' });
  await cancelled({ cancelled_by: 'courier', reason: '011' });
  assert.deepEqual(actions(), ['on_cancel']);
  assert.equal(h.sent[0].message.order.cancellation.reason.id, '011');
  const row = await orderRow();
  assert.deepEqual([row.status, row.cancel_reason_code], ['rto_initiated', '011']);
  const [[event]] = await h.pool.query("SELECT detail FROM ondc_order_events WHERE to_status = 'rto_initiated'");
  assert.equal(event.detail, '011 by courier');
  assert.deepEqual(await dead(), []);
});

// ─── Crash and silence ───

test('a buyer app that does not answer gets every message later, with the same id', { skip }, async () => {
  h.setBuyerAnswer(() => { throw new Error('timeout'); });
  await cancelled({ items: [{ product_id: 6, qty: 1 }] });
  await deliver();
  await update([returnOf()]);
  await returned({ status: 'vendor_approved' });
  const first = h.sent[0];
  h.reset();
  await later();
  assert.deepEqual(actions(), ['on_update', 'on_update', 'on_update']);
  assert.equal(h.sent[0].context.message_id, first.context.message_id);
  assert.deepEqual(h.sent[0].message, first.message);
  assert.equal(h.sent[1].context.message_id, 'upd-1');
  assert.equal(side(h.sent[1].message.order, 'Return')[0].state.descriptor.code, 'Return_Initiated'); // as it was then
  h.reset();
  await later();
  assert.equal(h.sent.length, 0);
});

test('a crash after the database change, before the send: the job sends it, once', { skip }, async () => {
  const { saveBuyerCancel } = require('../src/services/ondc/liveOrder');
  const { createReturns } = require('../src/services/ondc/liveReturns');
  await deliver();
  h.reset();
  await createReturns('order-1', [returnOf()], h.context({ message_id: 'upd-7' })); // and here the server stops
  assert.equal(h.sent.length, 0);
  await Promise.all([retryCallbacks(), retryCallbacks()]);
  assert.deepEqual(h.sent.map(p => [p.context.action, p.context.message_id]), [['on_update', 'upd-7']]);

  await confirm();
  await saveBuyerCancel('order-1', 1, '006', 'buyer.example', 'can-7');
  assert.equal(h.sent.length, 0);
  await retryCallbacks();
  assert.deepEqual(h.sent.map(p => [p.context.action, p.context.message_id, p.message.order.cancellation.reason.id]), [['on_cancel', 'can-7', '006']]);
});

test('a buyer cancel is answered at once, even when an earlier message waits for its next try', { skip }, async () => {
  h.setBuyerAnswer(() => { throw new Error('timeout'); });
  await send('order.status_changed', { ondc_order_id: 'order-1', status: 'ready_to_ship' });
  h.reset();
  await h.call(app.handleCancel, { order_id: 'order-1', cancellation_reason_id: '006' });
  assert.deepEqual(actions(), ['on_status', 'on_cancel']);
  assert.equal(h.sent[1].context.message_id, 'msg-1');
});

test('database down at /update: NACK 31001', { skip }, async () => {
  const { query } = h.pool;
  h.pool.query = async () => { throw new Error('ECONNREFUSED'); };
  try { assert.equal(errorOf(await update([returnOf()])), '31001'); } finally { h.pool.query = query; }
});

test('the certification triggers never touch a live order', { skip }, async () => {
  const old = [process.env.ENABLE_CERT_TRIGGERS, process.env.ADMIN_TOKEN];
  Object.assign(process.env, { ENABLE_CERT_TRIGGERS: 'true', ADMIN_TOKEN: 'secret-admin-token-for-tests-only' });
  try {
    for (const name of ['merchant-update', 'merchant-return-update', 'merchant-cancel', 'merchant-status']) {
      const res = await fetch(url.replace('/webhooks/cottkart', `/trigger/${name}/order-1`), { method: 'POST', body: '{"state":"Return_Approved"}',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Token': process.env.ADMIN_TOKEN } });
      assert.equal(res.status, 409, name);
    }
  } finally { [process.env.ENABLE_CERT_TRIGGERS, process.env.ADMIN_TOKEN] = old.map(v => v ?? ''); }
  assert.equal(h.sent.length, 0);
});
