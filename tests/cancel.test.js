const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, confirmLive, calls } = require('./helpers/liveOrder');
const { updateOrderStatus } = require('../src/services/ondc/order.service');

let app, fake;
const confirm = async over => {
  await clean(fake);
  app = h.startApp();
  await confirmLive(app, over);
  h.reset();
};
before(async () => { if (!skip) fake = await startLive(); });
beforeEach(async () => { if (!skip) await confirm(); });
after(async () => { await fake?.close(); await h.pool.end(); });
const cancel = (ctx) => h.call(app.handleCancel, { order_id: 'order-1', cancellation_reason_id: '001' }, ctx);
const status = async () => (await h.pool.query("SELECT status FROM ondc_orders WHERE ondc_order_id = 'order-1'"))[0][0].status;
const errorOf = answer => answer.message.error?.code;

test('cancel works after a restart, with the full order in on_cancel', { skip }, async () => {
  app = h.startApp();
  assert.equal((await cancel()).message.ack.status, 'ACK');
  assert.deepEqual(h.sent.map(p => p.context.action), ['on_cancel']);
  assert.equal(h.sent[0].message.order.state, 'Cancelled');
  assert.equal(h.sent[0].message.order.billing.name, 'Asha');
  assert.equal(await status(), 'cancelled');
  assert.deepEqual(calls(fake, 'B5').map(c => c.body), [{ ondc_cancel_reason_code: '001', requested_by: 'buyer' }]);
  assert.equal(fake.orders.get('order-1').status, 'cancelled');
  const [[row]] = await h.pool.query('SELECT cancel_reason_code, cancelled_by FROM ondc_orders');
  assert.deepEqual([row.cancel_reason_code, row.cancelled_by], ['001', 'buyer.example']);
});

test('delivered or picked up: NACK 50001, also after a restart', { skip }, async () => {
  for (const state of ['shipped', 'delivered']) {
    await updateOrderStatus('order-1', state);
    app = h.startApp();
    assert.equal(errorOf(await cancel()), '50001', state);
  }
  assert.equal(h.sent.length, 0);
  assert.equal(calls(fake, 'B5').length, 0);
});

test('cancel twice at once: both ACKed, one on_cancel, one CottKart call', { skip }, async () => {
  const answers = await Promise.all([cancel(), cancel(h.context({ message_id: 'msg-2' }))]);
  assert.deepEqual(answers.map(a => a.message.ack.status), ['ACK', 'ACK']);
  assert.equal(h.sent.length, 1);
  assert.equal(calls(fake, 'B5').length, 1);
});

test('CottKart is down: NACK 31001, order unchanged, the retry works', { skip }, async () => {
  fake.next('B5', { status: 500 });
  assert.equal(errorOf(await cancel()), '31001');
  assert.equal(h.sent.length, 0);
  assert.equal(await status(), 'confirmed');
  assert.equal((await cancel()).message.ack.status, 'ACK');
  assert.equal(await status(), 'cancelled');
});

test('CottKart refuses: NACK 50001, order unchanged', { skip }, async () => {
  fake.next('B5', { body: { accepted: false, refund_amount: 0, reason: 'ALREADY_SHIPPED' } });
  assert.equal(errorOf(await cancel()), '50001');
  assert.equal(h.sent.length, 0);
  assert.equal(await status(), 'confirmed');
  assert.equal((await cancel()).message.ack.status, 'ACK'); // asking again is allowed
});

test('an order still on hold can be cancelled, and is not released afterwards', { skip }, async () => {
  await clean(fake);
  fake.next('B2a', { status: 500 });
  await confirmLive(app);
  assert.equal(await status(), 'created');
  assert.equal((await cancel()).message.ack.status, 'ACK');
  assert.equal(h.sent.at(-1).context.action, 'on_cancel');
  await h.pool.query('UPDATE cottkart_outbox SET next_attempt_at = NOW() - INTERVAL 1 SECOND');
  await require('../src/services/cottkart/outbox').runOutbox();
  assert.equal(fake.orders.get('order-1').status, 'cancelled');
  assert.equal(await status(), 'cancelled');
});

test('a live cancel without a reason: 30012', { skip }, async () => {
  assert.equal(errorOf(await h.call(app.handleCancel, { order_id: 'order-1' })), '30012');
  assert.equal(await status(), 'confirmed');
});

test('database down: NACK 31001 instead of silence', { skip }, async () => {
  const query = h.pool.query;
  h.pool.query = async () => { throw new Error('ECONNREFUSED'); };
  try { assert.equal(errorOf(await cancel()), '31001'); } finally { h.pool.query = query; }
});

test('cash on delivery is NOT-PAID, prepaid is PAID', { skip }, async () => {
  for (const [type, want] of [['ON-FULFILLMENT', 'NOT-PAID'], ['ON-ORDER', 'PAID']]) {
    await confirm({ payment: { type } });
    await cancel();
    assert.equal(h.sent[0].message.order.payment.status, want);
  }
});

test("unknown order or another buyer app's order: 30018", { skip }, async () => {
  assert.equal(errorOf(await cancel(h.context({ bap_id: 'evil.example' }))), '30018');
  assert.equal(await status(), 'confirmed');
  assert.equal(errorOf(await h.call(app.handleCancel, { order_id: 'nope' })), '30018');
});
