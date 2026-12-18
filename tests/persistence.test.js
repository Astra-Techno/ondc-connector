const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, liveOrder, confirmLive, calls } = require('./helpers/liveOrder');
const { updateOrderStatus } = require('../src/services/ondc/order.service');

let app, fake;
before(async () => { if (!skip) fake = await startLive(); });
beforeEach(async () => {
  if (skip) return;
  await clean(fake);
  app = h.startApp();
  await confirmLive(app);
});
after(async () => { await fake?.close(); await h.pool.end(); });
const row = async () => (await h.pool.query("SELECT * FROM ondc_orders WHERE ondc_order_id = 'order-1'"))[0][0];
const last = () => h.sent.at(-1);
const restart = () => { h.reset(); app = h.startApp(); };

test('after a restart /status, /track and /update still know the order', { skip }, async () => {
  const quote = last().message.order.quote;
  restart();
  await updateOrderStatus('order-1', 'shipped', { source: 'cottkart' });

  assert.equal((await h.call(app.handleStatus, { order_id: 'order-1' })).message.ack.status, 'ACK');
  assert.equal(last().context.action, 'on_status');
  assert.equal(last().message.order.state, 'In-progress');
  assert.equal(last().message.order.fulfillments[0].state.descriptor.code, 'Order-picked-up');
  assert.deepEqual(last().message.order.quote, quote);
  assert.equal(last().message.order.billing.name, 'Asha');

  await h.pool.query("UPDATE ondc_orders SET tracking_url = 'https://track.example/1'");
  await h.call(app.handleTrack, { order_id: 'order-1' });
  assert.equal(last().context.action, 'on_track');

  const asked = await h.call(app.handleUpdate, { update_target: 'item', order: { id: 'order-1', fulfillments: [{ type: 'Return', id: 'r1', tags: [] }] } });
  assert.equal(asked.message.error.code, '30005'); // it knows the order, and that this is not a return request
});

test('a repeated /confirm gets the same answer and never resets the status', { skip }, async () => {
  const first = h.sent.find(p => p.context.action === 'on_confirm').message;
  fake.calls.length = 0;
  await updateOrderStatus('order-1', 'delivered');
  for (const again of [() => h.reset(), restart]) {
    again();
    await h.call(app.handleConfirm, { order: liveOrder() });
    assert.equal(h.sent.length, 1);
    assert.deepEqual(last().message, first);
    assert.equal((await row()).status, 'delivered');
    assert.equal(fake.calls.length, 0);
  }
});

test('two /confirm at once make one order', { skip }, async () => {
  await h.pool.query('DELETE FROM ondc_orders'); fake.orders.clear(); restart();
  const answers = await Promise.all([h.call(app.handleConfirm, { order: liveOrder() }), h.call(app.handleConfirm, { order: liveOrder() })]);
  assert.deepEqual(answers.map(a => a.message.ack.status), ['ACK', 'ACK']);
  assert.equal(fake.orders.size, 1);
  assert.equal((await h.pool.query('SELECT id FROM ondc_orders'))[0].length, 1);
});

test('if the order cannot be saved it is not confirmed, and the retry works', { skip }, async () => {
  await h.pool.query('DELETE FROM ondc_orders'); restart();
  fake.calls.length = 0;
  const query = h.pool.query;
  h.pool.query = function (sql, ...rest) {
    return /INSERT INTO ondc_orders/.test(sql) ? Promise.reject(new Error('disk full')) : query.call(h.pool, sql, ...rest);
  };
  let answer;
  try { answer = await h.call(app.handleConfirm, { order: liveOrder() }); } finally { h.pool.query = query; }
  assert.equal(answer.message.error.code, '31001'); // the buyer app repeats /confirm
  assert.equal(h.sent.length, 0);
  assert.equal(calls(fake, 'B2').length, 0);
  await h.call(app.handleConfirm, { order: liveOrder() });
  assert.equal(last().message.order.state, 'Created');
});

test('undone by MySQL because of a deadlock: saved on the next try, given up after three', { skip }, async () => {
  const query = h.pool.query;
  const confirm = async (id, deadlocks, ctx) => {
    let tries = 0;
    h.pool.query = function (sql, ...rest) {
      if (/INSERT INTO ondc_orders/.test(sql) && ++tries <= deadlocks) return Promise.reject(Object.assign(new Error('Deadlock found'), { code: 'ER_LOCK_DEADLOCK' }));
      return query.call(h.pool, sql, ...rest);
    };
    try { await h.call(app.handleConfirm, { order: liveOrder({ id }) }, ctx); } finally { h.pool.query = query; }
    return [tries, (await h.pool.query('SELECT id FROM ondc_orders WHERE ondc_order_id = ?', [id]))[0].length];
  };
  await h.pool.query('DELETE FROM ondc_orders'); restart();
  assert.deepEqual(await confirm('order-1', 3), [3, 0]);
  assert.deepEqual(await confirm('order-1', 2), [3, 1]);
  assert.deepEqual(await confirm('wb-9', 1, h.context({ bap_id: 'workbench.ondc.tech', bap_uri: 'https://wb.example', transaction_id: 'wb-9' })), [2, 1]);
});

test('stopped between saving and answering: the retry finishes the job', { skip }, async () => {
  await h.pool.query("UPDATE ondc_orders SET on_confirm = NULL, confirm_state = 'validating', status = 'created'"); restart();
  await h.call(app.handleConfirm, { order: liveOrder() });
  assert.equal(last().message.order.state, 'Created');
  assert.ok((await row()).on_confirm);
  assert.equal(fake.orders.size, 1);
});

test("another buyer app can't read or take over the order", { skip }, async () => {
  h.reset();
  const other = h.context({ bap_id: 'evil.example', bap_uri: 'https://evil.example', transaction_id: 'txn-9' });
  const res = await h.call(app.handleStatus, { order_id: 'order-1' }, other);
  assert.equal(res.message.error.code, '30018');
  assert.equal((await h.call(app.handleTrack, { order_id: 'order-1' }, other)).message.error.code, '30018');
  await h.call(app.handleUpdate, { update_target: 'item', order: { id: 'order-1', fulfillments: [] } }, other);
  assert.equal(h.sent.length, 0);
  assert.equal((await h.call(app.handleConfirm, { order: liveOrder() }, other)).message.error.code, '31002');
  assert.equal(h.sent.length, 0);
  assert.equal((await row()).bap_id, 'buyer.example');
});

test('certification orders are marked, and a new run may reuse the id', { skip }, async () => {
  const wb = t => h.context({ bap_id: 'workbench.ondc.tech', bap_uri: 'https://wb.example', transaction_id: t });
  const order = h.order({ id: 'wb-1' });
  await h.call(app.handleConfirm, { order }, wb('a'));
  await updateOrderStatus('wb-1', 'cancelled');
  await h.call(app.handleConfirm, { order }, wb('b'));
  const [[r]] = await h.pool.query("SELECT status, is_test, transaction_id FROM ondc_orders WHERE ondc_order_id = 'wb-1'");
  assert.deepEqual([r.status, r.is_test, r.transaction_id], ['confirmed', 1, 'b']);
});

test('the settlement job skips certification orders', { skip }, async () => {
  const { pool } = h;
  await pool.query(`INSERT INTO ondc_orders (tenant_id, vendor_id, ondc_order_id, status, total_amount, is_test, delivered_at, payment, raw_payload)
    SELECT 1, 1, id, 'delivered', 100, is_test, NOW() - INTERVAL 9 DAY, '{"@ondc/org/buyer_app_finder_fee_type":"percent","@ondc/org/buyer_app_finder_fee_amount":"3"}',
      '{"message":{"order":{"quote":{"price":{"value":"100.00"}},"items":[{"id":"P5"}]}}}' FROM (SELECT 'settle-live' AS id, 0 AS is_test UNION SELECT 'settle-test', 1) o`);
  await require('../src/services/settlement.service').generateDailySettlements();
  const [rows] = await pool.query("SELECT ondc_order_id FROM settlements WHERE ondc_order_id LIKE 'settle-%'");
  assert.deepEqual(rows.map(r => r.ondc_order_id), ['settle-live']);
});
