const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, liveOrder, confirmLive, orderRow, calls, moves, failNextMove } = require('./helpers/liveOrder');
const { resumeConfirms } = require('../src/services/ondc/liveOrder');
const { runOutbox } = require('../src/services/cottkart/outbox');

let app, fake;
before(async () => { if (!skip) fake = await startLive(); });
beforeEach(async () => { if (skip) return; await clean(fake); app = h.startApp(); });
after(async () => { await fake?.close(); await h.pool.end(); });

const confirm = (over, ctx) => h.call(app.handleConfirm, { order: liveOrder(over) }, ctx);
const init = over => h.call(app.handleInit, { order: liveOrder(over) });
const errorOf = answer => answer.message.error?.code;
// Without the "Accepted" that follows every released order; the first test checks that one
const confirms = () => h.sent.filter(p => p.message.order?.state !== 'Accepted');
const sentActions = () => confirms().map(p => p.context.action);
const nack = code => ({ message: { ack: { status: 'NACK' } }, error: { code } });
const onConfirmGets = answer => h.setBuyerAnswer(p => (p.context.action === 'on_confirm' ? answer : { message: { ack: { status: 'ACK' } } }));
// Time passes, then the 30-second worker runs
const later = async (minutes = 3) => {
  await h.pool.query('UPDATE ondc_orders SET updated_at = updated_at - INTERVAL ? MINUTE, cottkart_synced_at = cottkart_synced_at - INTERVAL ? MINUTE', [minutes, minutes]);
  await h.pool.query('UPDATE cottkart_outbox SET next_attempt_at = NOW() - INTERVAL 1 SECOND, updated_at = NOW() - INTERVAL ? MINUTE', [minutes]);
  await runOutbox();
  await resumeConfirms();
  await h.settle();
};
// The next query that matches fails, like a crash at that point
const failQuery = pattern => {
  const { query } = h.pool;
  h.pool.query = function (sql, ...rest) {
    if (!pattern.test(sql)) return query.call(h.pool, sql, ...rest);
    h.pool.query = query;
    return Promise.reject(new Error('the server stopped here'));
  };
};
const assertOneReleasedOrder = async () => {
  const row = await orderRow();
  assert.deepEqual([row.status, row.confirm_state], ['confirmed', 'accepted']);
  assert.equal(fake.orders.size, 1);
  assert.equal(fake.orders.get('order-1').status, 'confirmed');
  assert.equal(row.cottkart_order_id, fake.orders.get('order-1').cottkart_order_id);
  assert.equal(fake.products.find(p => p.id === 5).stock, 8);
  const [events] = await h.pool.query('SELECT from_status, to_status FROM ondc_order_events');
  assert.deepEqual(events.map(e => [e.from_status, e.to_status]), [['created', 'confirmed']]);
};

test('hold, ACK, on_confirm, then release to the vendor', { skip }, async () => {
  assert.equal((await confirmLive(app)).message.ack.status, 'ACK');
  assert.deepEqual(fake.calls.map(c => c.name), ['B1', 'B2', 'B2a']);
  assert.deepEqual(h.sent.map(p => [p.context.action, p.message.order.state]), [['on_confirm', 'Created'], ['on_status', 'Accepted']]);
  const { order } = h.sent[0].message;
  assert.equal(order.state, 'Created');
  assert.equal(order.fulfillments[0].state.descriptor.code, 'Pending');
  await assertOneReleasedOrder();
  assert.deepEqual(moves.map(m => m.slice(0, 2)), [['order-1', 'confirmed']]);

  const { body } = calls(fake, 'B2')[0];
  const [[quote]] = await h.pool.query("SELECT quote_id FROM ondc_quotes WHERE stage = 'init'");
  assert.ok(quote.quote_id);
  assert.deepEqual([body.ondc_order_id, body.quote_id, body.vendor_id, body.quote_total, body.items, body.payment.collected_by],
    ['order-1', quote.quote_id, '5', 240, [{ product_id: '5', variant_id: null, qty: 2 }], 'BAP']);
  assert.deepEqual(body.fees, { finder_fee_pct: 3, finder_fee_amount: 7.2 });
  assert.equal(body.shipping.pincode, '600001');
});

test('the on_confirm has our real data: agreed quote, fee, bank and tax numbers', { skip }, async () => {
  const payment = { type: 'ON-ORDER', '@ondc/org/buyer_app_finder_fee_type': 'percent', '@ondc/org/buyer_app_finder_fee_amount': '2.5' };
  const tags = [{ code: 'bap_terms', list: [{ code: 'tax_number', value: '33BUYER0000A1Z5' }] }];
  await init({ payment });
  const agreed = h.sent.at(-1).message.order;
  h.reset();
  await confirm({ payment, tags });
  const { order } = h.sent[0].message;
  assert.equal(order.quote.price.value, agreed.quote.price.value);
  assert.equal(order.payment['@ondc/org/buyer_app_finder_fee_amount'], '2.5');
  assert.equal(order.payment['@ondc/org/settlement_details'][0].settlement_bank_account_no, '111');
  const value = (tag, code) => order.tags.find(t => t.code === tag).list.find(l => l.code === code)?.value;
  assert.equal(value('bpp_terms', 'tax_number'), '33ABCDE1234F1Z5');
  assert.equal(value('bpp_terms', 'provider_tax_number'), 'ABCDE1234F');
  assert.equal(value('bap_terms', 'tax_number'), '33BUYER0000A1Z5');
  assert.equal(value('bap_terms', 'static_terms'), undefined); // the buyer app sent none

  // The same fee in on_cancel
  await h.call(app.handleCancel, { order_id: 'order-1', cancellation_reason_id: '001' });
  const cancelled = h.sent.at(-1);
  assert.equal(cancelled.context.action, 'on_cancel');
  assert.equal(cancelled.message.order.payment['@ondc/org/buyer_app_finder_fee_amount'], '2.5');
  assert.equal(cancelled.message.order.payment['@ondc/org/settlement_details'][0].settlement_bank_account_no, '111');
});

test('a live order is never moved by the simulators', { skip }, async () => {
  process.env.ONDC_ON_NETWORK_LOGISTICS = 'true';
  try {
    await confirmLive(app);
    await new Promise(r => setTimeout(r, 1500));
    assert.deepEqual(sentActions(), ['on_confirm']);
  } finally { delete process.env.ONDC_ON_NETWORK_LOGISTICS; }
});

test('CottKart rejects: NACK 31002, and the order does not exist afterwards', { skip }, async () => {
  await init();
  h.reset();
  fake.products.find(p => p.id === 5).stock = 1;
  assert.equal(errorOf(await confirm()), '31002');
  assert.equal((await orderRow()).status, 'cancelled');
  for (const again of [() => confirm(), () => h.call(app.handleStatus, { order_id: 'order-1' }), () => h.call(app.handleTrack, { order_id: 'order-1' }),
    () => h.call(app.handleCancel, { order_id: 'order-1', cancellation_reason_id: '001' }),
    () => h.call(app.handleUpdate, { update_target: 'item', order: { id: 'order-1' } })]) assert.equal(errorOf(await again()), '30018');
  assert.equal(h.sent.length, 0);
  assert.equal(fake.orders.size, 0);
});

for (const [name, over, code] of [
  ['other items than at /init', { items: [{ id: 'P5', quantity: { count: 3 } }] }, '31002'],
  ['another total than at /init', { quote: { price: { value: '200.00' }, breakup: [] } }, '31002'],
  ['a finder fee above the limit', { payment: { type: 'ON-ORDER', '@ondc/org/buyer_app_finder_fee_type': 'percent', '@ondc/org/buyer_app_finder_fee_amount': '9' } }, '41001'],
]) {
  test(`${name}: ${code}, nothing saved and CottKart not asked`, { skip }, async () => {
    await init();
    h.reset();
    assert.equal(errorOf(await confirm(over)), code);
    assert.equal(h.sent.length, 0);
    assert.equal(await orderRow(), undefined);
    assert.equal(calls(fake, 'B2').length, 0);
  });
}
test('/confirm without /init: 31002', { skip }, async () => { assert.equal(errorOf(await confirm()), '31002'); });

// ─── Stops and repeats ───

test('CottKart does not answer in time: 31001, and the retry gives one order', { skip }, async () => {
  await init();
  h.reset();
  fake.next('B2', { hang: true });
  assert.equal(errorOf(await confirm()), '31001');
  assert.equal(h.sent.length, 0);
  assert.equal((await confirm()).message.ack.status, 'ACK');
  assert.deepEqual(sentActions(), ['on_confirm']);
  await assertOneReleasedOrder();
});

test('stopped after the hold, before it was saved: the retry finds the same CottKart order', { skip }, async () => {
  await init();
  h.reset();
  failQuery(/SET confirm_state = 'awaiting_ack'/);
  assert.equal(errorOf(await confirm()), '31001');
  assert.equal(fake.orders.size, 1);
  assert.equal((await confirm()).message.ack.status, 'ACK');
  await assertOneReleasedOrder();
});

test('stopped after the hold was saved, before on_confirm: sent by the worker, or on the retry', { skip }, async () => {
  for (const recover of [later, confirm]) {
    await clean(fake);
    await init();
    h.reset();
    const body = { context: h.context(), message: { order: liveOrder() } };
    await app.handleConfirm({ body }, { status() { return this; }, json() { throw new Error('the server stopped here'); } }).catch(() => {});
    assert.equal((await orderRow()).confirm_state, 'awaiting_ack');
    assert.equal(h.sent.length, 0);
    await recover();
    assert.deepEqual(sentActions(), ['on_confirm']);
    await assertOneReleasedOrder();
  }
});

test('stopped after the buyer app accepted, before we saved that: the same on_confirm goes out again', { skip }, async () => {
  await init();
  h.reset();
  const { getConnection } = h.pool;
  h.pool.getConnection = async () => { throw new Error('the server stopped here'); };
  try { await confirm(); } finally { h.pool.getConnection = getConnection; }
  assert.equal((await orderRow()).confirm_state, 'awaiting_ack');
  await later();
  assert.deepEqual(sentActions(), ['on_confirm', 'on_confirm']);
  assert.deepEqual(h.sent[1].message, h.sent[0].message);
  await assertOneReleasedOrder();
});

test('CottKart is down at the release: the outbox tries again', { skip }, async () => {
  fake.next('B2a', { status: 500 });
  await confirmLive(app);
  const row = await orderRow();
  assert.deepEqual([row.status, row.confirm_state], ['created', 'accepted']);
  await later();
  await assertOneReleasedOrder();
});

test('stopped after the release, before the order was moved: repeated without harm', { skip }, async () => {
  failNextMove();
  await confirmLive(app);
  assert.equal((await orderRow()).status, 'created');
  assert.equal(fake.orders.get('order-1').status, 'confirmed');
  await later();
  await assertOneReleasedOrder();
});

test('two /confirm at once: one order, one on_confirm, both ACKed', { skip }, async () => {
  await init();
  h.reset();
  const answers = await Promise.all([confirm(), confirm(), confirm()]);
  assert.deepEqual(answers.map(a => a.message.ack.status), ['ACK', 'ACK', 'ACK']);
  assert.ok(confirms().every(p => p.context.action === 'on_confirm'));
  for (const p of confirms()) assert.deepEqual(p.message, h.sent[0].message);
  await assertOneReleasedOrder();
  assert.equal(calls(fake, 'B2a').length, 1);
});

test('a repeated /confirm of a finished order gets the stored answer', { skip }, async () => {
  await confirmLive(app);
  const first = h.sent[0].message;
  h.reset();
  app = h.startApp();
  assert.equal((await confirm()).message.ack.status, 'ACK');
  assert.deepEqual(h.sent.map(p => p.message), [first]);
  await assertOneReleasedOrder();
  assert.equal(calls(fake, 'B2').length, 1);
});

// ─── The buyer app's answer ───

test('the buyer app refuses on_confirm: hold freed with 998, order cancelled', { skip }, async () => {
  onConfirmGets(nack('23002'));
  await confirmLive(app);
  const row = await orderRow();
  assert.deepEqual([row.status, row.confirm_state, row.cancel_reason_code], ['cancelled', 'failed', '998']);
  assert.deepEqual(calls(fake, 'B5').map(c => c.body), [{ ondc_cancel_reason_code: '998', requested_by: 'system' }]);
  assert.equal(calls(fake, 'B2a').length, 0);
  assert.deepEqual(moves.map(([id, status, o]) => [id, status, o.cancel]), [['order-1', 'cancelled', { reason_code: '998', cancelled_by: 'seller.example' }]]);

  // A late retry hears that it is cancelled, and /status shows it
  h.reset();
  await confirm();
  assert.equal(h.sent[0].message.order.state, 'Cancelled');
  await h.call(app.handleStatus, { order_id: 'order-1' });
  assert.equal(h.sent[1].message.order.state, 'Cancelled');
  assert.equal(h.sent[1].error, undefined);
});

test('still waiting for the buyer app: current state plus 31003; offered again, then 998 after 10 minutes', { skip }, async () => {
  onConfirmGets(nack('23001'));
  await confirmLive(app);
  h.reset({ keepAnswer: true });
  for (const [handler, action, message] of [['handleStatus', 'on_status', { order_id: 'order-1' }], ['handleTrack', 'on_track', { order_id: 'order-1' }],
    ['handleCancel', 'on_cancel', { order_id: 'order-1', cancellation_reason_id: '001' }],
    ['handleUpdate', 'on_update', { update_target: 'item', order: { id: 'order-1' } }]]) {
    h.reset({ keepAnswer: true });
    assert.equal((await h.call(app[handler], message)).message.ack.status, 'ACK', action);
    assert.deepEqual(sentActions(), [action]);
    assert.equal(h.sent[0].error.code, '31003', action);
    assert.equal(h.sent[0].message.order.state, 'Created', action);
  }
  assert.equal((await orderRow()).status, 'created');
  assert.equal(calls(fake, 'B5').length, 0);

  h.reset({ keepAnswer: true });
  await later(3);
  assert.deepEqual(sentActions(), ['on_confirm']);
  assert.equal((await orderRow()).confirm_state, 'awaiting_ack');
  await later(10);
  assert.deepEqual([(await orderRow()).status, (await orderRow()).cancel_reason_code], ['cancelled', '998']);
  await later();
  assert.equal(fake.orders.get('order-1').status, 'cancelled');
});

test('CottKart let the hold go before the release: the buyer app is told with 998', { skip }, async () => {
  fake.next('B2a', { body: { status: 'cancelled' } });
  await confirmLive(app);
  const row = await orderRow();
  assert.deepEqual([row.status, row.confirm_state, row.cancel_reason_code], ['cancelled', 'failed', '998']);
  assert.equal(moves.length, 1);
});

test('stopped halfway through a 998 cancel: the worker finishes it', { skip }, async () => {
  onConfirmGets(nack('23002'));
  failNextMove();
  await confirmLive(app);
  assert.deepEqual([(await orderRow()).status, (await orderRow()).confirm_state], ['created', 'failed']);
  await later();
  assert.equal((await orderRow()).status, 'cancelled');
  assert.equal(moves.length, 1);
});

test('a /confirm that is never repeated after 31001 is closed after an hour', { skip }, async () => {
  await init();
  fake.next('B2', { status: 500 });
  assert.equal(errorOf(await confirm()), '31001');
  await later(30);
  assert.equal((await orderRow()).confirm_state, 'validating');
  await later(31);
  assert.deepEqual([(await orderRow()).status, (await orderRow()).confirm_state], ['cancelled', 'failed']);
});

test('no money is settled and no tenant is told for an order that was not accepted', { skip }, async () => {
  await h.pool.query("INSERT INTO webhooks (tenant_id, event, url, is_active) VALUES (1, 'order.confirmed', 'http://127.0.0.1:1/hook', 1)");
  try {
    const told = async () => (await h.pool.query('SELECT id FROM webhook_logs'))[0].length;
    onConfirmGets(nack('23001'));
    await confirmLive(app);
    assert.equal(await told(), 0);
    h.reset();
    await later();
    assert.equal(await told(), 1);
  } finally { await h.pool.query('DELETE FROM webhook_logs'); await h.pool.query('DELETE FROM webhooks'); }
});

// ─── Last, because a Workbench order keeps sending simulated updates ───

test('certification orders never reach CottKart', { skip }, async () => {
  await h.call(app.handleConfirm, { order: h.order({ id: 'wb-1' }) }, h.context({ bap_id: 'workbench.ondc.tech', bap_uri: 'https://wb.example' }));
  await later();
  assert.equal(fake.calls.length, 0);
  assert.equal((await orderRow('wb-1')).confirm_state, null);
  assert.equal((await h.pool.query('SELECT id FROM cottkart_outbox'))[0].length, 0);
});

test('live and certification messages have the same shape', { skip }, async () => {
  // Every key path; list entries with a code are told apart by it
  const shape = (value, at = '') => (Array.isArray(value) ? value.flatMap(v => shape(v, `${at}[${v?.code || v?.['@ondc/org/title_type'] || ''}]`))
    : value && typeof value === 'object' ? Object.entries(value).flatMap(([k, v]) => shape(v, `${at}.${k}`)) : [at]);
  const tags = [{ code: 'bap_terms', list: [{ code: 'static_terms', value: 'x' }, { code: 'tax_number', value: 'y' }] }];
  const seen = {};
  for (const [kind, over, ctx] of [['live', {}, h.context()],
    ['cert', { id: 'wb-1' }, h.context({ bap_id: 'workbench.ondc.tech', bap_uri: 'https://wb.example', transaction_id: 'txn-wb' })]]) {
    for (const [handler, action] of [['handleSelect', 'on_select'], ['handleInit', 'on_init'], ['handleConfirm', 'on_confirm']]) {
      await h.call(app[handler], { order: liveOrder({ tags, payment: { type: 'ON-ORDER', collected_by: 'BAP' }, ...over }) }, ctx);
      const sent = h.sent.find(p => p.context.action === action && p.context.transaction_id === ctx.transaction_id);
      const order = { ...sent.message.order, fulfillments: sent.message.order.fulfillments.filter(f => f.type === 'Delivery') }; // Workbench also gets a Buyer-Delivery offer
      (seen[action] ??= {})[kind] = [...new Set(shape(order))].sort();
    }
  }
  // A sample note and picture for the courier, which live orders don't have
  const sample = path => /\.start\.instructions\./.test(path);
  for (const [action, { live, cert }] of Object.entries(seen)) assert.deepEqual(live, cert.filter(p => !sample(p)), action);
});

test('CottKart cancels before the buyer app accepted on_confirm: it stays cancelled', { skip }, async () => {
  onConfirmGets(nack('23001'));
  await confirmLive(app);
  assert.equal((await orderRow()).confirm_state, 'awaiting_ack');
  await require('../src/services/ondc/orderEvents').moveOrder('order-1', 'cancelled', { cancel: { reason_code: '002', cancelled_by: 'vendor' } });
  h.reset();
  await h.pool.query('UPDATE ondc_orders SET updated_at = NOW() - INTERVAL 5 MINUTE');
  await require('../src/services/ondc/liveOrder').resumeConfirms();
  await confirm();
  await h.call(app.handleStatus, { order_id: 'order-1' });
  assert.deepEqual([...new Set(h.sent.map(p => p.message.order.state))], ['Cancelled']);
  assert.equal(h.sent.at(-1).error, undefined);
  const row = await orderRow();
  assert.deepEqual([row.status, row.confirm_state === 'accepted', calls(fake, 'B2a').length], ['cancelled', false, 0]);
});
