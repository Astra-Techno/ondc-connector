const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, confirmLive, calls } = require('./helpers/liveOrder');
const { runOutbox, MAX_TRIES } = require('../src/services/cottkart/outbox');

let app, fake;
before(async () => {
  if (skip) return;
  fake = await startLive();
  await h.pool.query("INSERT INTO tenants (id, name, slug, status) VALUES (2, 'U', 'u', 'active')");
  await h.pool.query(`INSERT INTO tenant_ondc_config (tenant_id, subscriber_id, subscriber_url, unique_key_id, signing_public_key, signing_private_key,
    encryption_public_key, encryption_private_key, is_active) VALUES (2, 'other.example', 'https://other.example', 'k1', '', '', '', '', 1)`);
});
beforeEach(async () => {
  if (skip) return;
  await clean(fake);
  for (const t of ['settlement_reconciliation', 'settlement_audit_log']) await h.pool.query(`DELETE FROM ${t}`);
  app = h.startApp();
  for (const id of ['order-1', 'order-2']) await confirmLive(app, { id }, h.context({ transaction_id: `txn-${id}` }));
  h.reset(); fake.calls.length = 0;
});
after(async () => { await fake?.close(); await h.pool.end(); });

const inr = value => ({ currency: 'INR', value });
const context = (over = {}) => ({ domain: 'ONDC:NTS10', location: { country: { code: 'IND' }, city: { code: 'std:044' } }, version: '2.0.0', action: 'recon',
  bap_id: 'buyer.example', bap_uri: 'https://buyer.example', bpp_id: 'seller.example', bpp_uri: 'https://seller.example',
  transaction_id: 'recon-txn', message_id: 'recon-1', timestamp: new Date().toISOString(), ttl: 'PT30S', ...over });
const reconOrder = (id, amount = '232.80', over = {}) => ({ id, amount: inr('240.00'), settlements: [{ id: `s-${id}`, payment_id: 'p1', status: 'SETTLED',
  settlement_ref_no: 'UTR1', amount: inr(amount), commission: inr('7.20'), withholding_amount: inr('0.00'), tcs: inr('1.20'), tds: inr('2.40'),
  updated_at: '2026-12-10T00:00:00Z' }], ...over });
const recon = (orders, over) => h.call(app.handleRecon, { orders }, context(over));
const onRecon = (orders, over) => h.call(app.handleOnRecon, { orders }, context({ action: 'on_recon', message_id: 'on-recon-1', ...over }));
const rows = async () => (await h.pool.query('SELECT * FROM settlement_reconciliation ORDER BY id'))[0];
const later = async () => { await h.pool.query("UPDATE cottkart_outbox SET next_attempt_at = NOW() - INTERVAL 1 SECOND WHERE status = 'pending'"); await runOutbox(); await h.settle(); };
const errorOf = answer => answer.message.error?.code;

test('a matched /recon: stored, checked with B9, answered with the certified accord', { skip }, async () => {
  assert.equal((await recon([reconOrder('order-1')])).message.ack.status, 'ACK');
  assert.deepEqual(calls(fake, 'B9').map(c => c.body), [{ ondc_order_id: 'order-1', recon_id: 'recon-1', bap_amount: 232.8, finder_fee: 7.2, withholding: 0,
    tds: 2.4, tcs: 1.2, settlement_ref: 'UTR1', settlement_date: Date.parse('2026-12-10T00:00:00Z') / 1000 }]);
  const [row] = await rows();
  assert.deepEqual([row.tenant_id, row.vendor_id, row.expected_amount, row.received_amount, row.difference, row.recon_status, row.accord, row.source, row.tds],
    [1, 1, '232.80', '232.80', '0.00', 'matched', 1, 'recon', '2.40']);
  assert.equal(h.sent.length, 1);
  const sent = JSON.parse(JSON.stringify(h.sent[0]));
  const order = reconOrder('order-1');
  assert.deepEqual(sent.message, { orders: [{ ...order, recon_accord: true, settlements: [{ ...order.settlements[0], recon_status: '01' }] }] });
  assert.deepEqual([sent.context.action, sent.context.message_id, sent.context.domain], ['on_recon', 'recon-1', 'ONDC:NTS10']);
  for (const key of ['core_version', 'country', 'city']) assert.ok(!(key in sent.context), key);
});

test('a difference gets recon_accord false with the difference, next to a matched order', { skip }, async () => {
  fake.next('B9', { body: { matched: false, cottkart_amount: 232.80, diff: 0.10, payout_status: 'pending' } });
  await recon([reconOrder('order-1', '232.70'), reconOrder('order-2')]);
  const [bad, good] = h.sent[0].message.orders;
  assert.deepEqual([bad.recon_accord, bad.counterparty_diff_amount, bad.settlements[0].recon_status], [false, inr('-0.10'), undefined]);
  assert.deepEqual([good.recon_accord, good.counterparty_diff_amount], [true, undefined]);
  assert.deepEqual((await rows()).map(r => [r.recon_status, r.accord, r.difference]), [['underpaid', 0, '-0.10'], ['matched', 1, '0.00']]);
  const [audit] = (await h.pool.query('SELECT event_type, ondc_order_id FROM settlement_audit_log'))[0];
  assert.deepEqual([audit.event_type, audit.ondc_order_id], ['recon_discrepancy_detected', 'order-1']);
});

test('the same /recon again: one row, one B9, one answer', { skip }, async () => {
  await Promise.all([recon([reconOrder('order-1')]), recon([reconOrder('order-1')])]);
  await recon([reconOrder('order-1')]);
  await later();
  assert.deepEqual([(await rows()).length, calls(fake, 'B9').length, h.sent.length], [1, 1, 1]);
});

test('CottKart down: no on_recon and no accord until it answers; what it answered before is not asked again', { skip }, async () => {
  fake.next('B9', { body: { matched: true, cottkart_amount: 232.80, diff: 0, payout_status: 'paid' } });
  fake.next('B9', { status: 503 });
  assert.equal((await recon([reconOrder('order-1'), reconOrder('order-2')])).message.ack.status, 'ACK');
  assert.equal(h.sent.length, 0);
  assert.deepEqual((await rows()).map(r => [r.expected_amount, r.recon_status, r.accord]), [['232.80', 'matched', 1], [null, 'pending', null]]);
  fake.next('B9', { body: {} }); // an answer without a verdict is no answer
  await later();
  assert.equal(h.sent.length, 0);
  await later();
  assert.deepEqual(h.sent[0].message.orders.map(o => o.recon_accord), [true, true]);
  assert.equal(calls(fake, 'B9').filter(c => c.body.ondc_order_id === 'order-1').length, 1);
});

test('CottKart never answers: the job is dead and nothing was agreed', { skip }, async () => {
  for (let i = 0; i < MAX_TRIES; i++) fake.next('B9', { status: 500 });
  await recon([reconOrder('order-1')]);
  for (let i = 1; i < MAX_TRIES; i++) await later();
  assert.equal((await h.pool.query("SELECT status FROM cottkart_outbox WHERE kind = 'settlement'"))[0][0].status, 'dead');
  assert.deepEqual([h.sent.length, (await rows())[0].accord], [0, null]);
});

test('on_recon that the buyer app did not take is sent again, without another B9', { skip }, async () => {
  h.setBuyerAnswer(() => ({ message: { ack: { status: 'NACK' } }, error: { code: '23001' } }));
  await recon([reconOrder('order-1')]);
  h.setBuyerAnswer(() => ({ message: { ack: { status: 'ACK' } } }));
  await later(); await later();
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[0].context.message_id, h.sent[1].context.message_id);
  assert.equal(calls(fake, 'B9').length, 1);
});

test('only the buyer app and the tenant of an order may reconcile it', { skip }, async () => {
  assert.equal(errorOf(await recon([reconOrder('order-1')], { bap_id: 'evil.example', bap_uri: 'https://evil.example' })), '30018');
  assert.equal(errorOf(await recon([reconOrder('order-1')], { bpp_id: 'other.example' })), '30018');
  assert.equal(errorOf(await recon([reconOrder('nobody')])), '30018');
  assert.deepEqual([(await rows()).length, calls(fake, 'B9').length, h.sent.length], [0, 0, 0]);

  await recon([reconOrder('order-1'), reconOrder('nobody')]); // a strange order doesn't block the others, and is not agreed
  assert.deepEqual(h.sent[0].message.orders.map(o => [o.id, o.recon_accord, o.counterparty_diff_amount]), [['order-1', true, undefined], ['nobody', false, undefined]]);
  assert.equal(calls(fake, 'B9').length, 1);
});

test('unreadable figures are refused, never read as zero', { skip }, async () => {
  for (const orders of [undefined, [], [null], [{ id: 'order-1' }], [reconOrder('order-1', 'abc')], [reconOrder('order-1'), reconOrder('order-1')],
    [reconOrder('order-1', '10', { settlements: 'x' })], [reconOrder('order-1', '10', { settlements: [{ amount: { currency: 'USD', value: '10' } }] })]]) {
    assert.equal(errorOf(await recon(orders)), '30000', JSON.stringify(orders));
  }
  assert.equal((await rows()).length, 0);
});

test('amounts of several settlements are added in paise', { skip }, async () => {
  const part = value => ({ id: value, amount: inr(value) });
  await recon([reconOrder('order-1', '0', { settlements: [part('0.10'), part('0.20'), part('232.50')] })]);
  const { body } = calls(fake, 'B9')[0];
  assert.deepEqual([body.bap_amount, body.finder_fee, body.tds, body.settlement_date], [232.8, null, null, null]);
});

test('/on_recon: stored with the buyer app\'s own accord, B9, no callback; CottKart down only delays it', { skip }, async () => {
  fake.next('B9', { status: 500 });
  assert.equal((await onRecon([reconOrder('order-1', '232.80', { recon_accord: false }), reconOrder('order-2', '232.80', { recon_accord: true })])).message.ack.status, 'ACK');
  assert.deepEqual((await rows()).map(r => r.recon_status), ['pending', 'pending']);
  await onRecon([reconOrder('order-1', '232.80', { recon_accord: false }), reconOrder('order-2')]);
  await later();
  assert.deepEqual((await rows()).map(r => [r.source, r.recon_status, r.accord]), [['on_recon', 'matched', 0], ['on_recon', 'matched', 1]]);
  assert.equal(h.sent.length, 0);
});

test('certification /recon and /on_recon: today\'s answer, no row, no CottKart', { skip }, async () => {
  const wb = { bap_id: 'workbench.ondc.tech', bap_uri: 'https://wb.example' };
  await recon([reconOrder('anything')], wb);
  assert.equal((await onRecon([reconOrder('anything')], wb)).message.ack.status, 'ACK');
  await new Promise(r => setTimeout(r, 1200));
  assert.equal(h.sent.length, 1);
  const order = reconOrder('anything');
  assert.deepEqual(h.sent[0].message, { orders: [{ ...order, recon_accord: true, settlements: [{ ...order.settlements[0], recon_status: '01' }] }] });
  assert.deepEqual([(await rows()).length, fake.calls.length], [0, 0]);
});
