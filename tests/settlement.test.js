const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, confirmLive } = require('./helpers/liveOrder');
const { generateDailySettlements, settleOrder } = require('../src/services/settlement.service');
const { updateOrderStatus } = require('../src/services/ondc/order.service');
const { runInbox } = require('../src/services/cottkart/inbox');
const { onRefund } = require('../src/services/ondc/refunds');
const { hashApiKey } = require('../src/utils/apiKey');
const { toPaise, toRupees } = require('../src/utils/money');

let fake, server, base;
const heard = []; let deaf = false;
onRefund(async refund => { if (deaf) throw new Error('listener not ready'); heard.push([refund.ondc_order_id, refund.amount, refund.utr, refund.reason]); });

const TABLES = ['settlements', 'settlement_reconciliation', 'settlement_audit_log', 'ondc_refunds', 'ondc_returns', 'issue_grievances', 'cottkart_events', 'webhook_logs', 'webhooks'];
before(async () => {
  if (skip) return;
  fake = await startLive();
  await h.pool.query("INSERT INTO tenants (id, name, slug, status) VALUES (2, 'U', 'u', 'active')");
  await h.pool.query("INSERT INTO vendors (id, tenant_id, external_vendor_id, business_name, status) VALUES (20, 2, '20', 'Other Shop', 'active')");
  for (const [tenant, key] of [[1, 'key-1'], [2, 'key-2']]) {
    await h.pool.query('INSERT INTO api_keys (tenant_id, name, key_hash, is_active) VALUES (?, ?, ?, 1)', [tenant, key, hashApiKey(key)]);
  }
  server = require('../server').listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  heard.length = 0; deaf = false;
  if (skip) return;
  await clean(fake);
  for (const t of TABLES) await h.pool.query(`DELETE FROM ${t}`);
  await h.pool.query("UPDATE products SET is_returnable = 1, return_window = 'P7D'");
});
after(async () => { server?.close(); await fake?.close(); await h.pool.end(); });

const add = (table, row) => h.pool.query(`INSERT INTO ${table} SET ?`, [row]);
// A delivered live order of 240.00 with a 3% finder fee
const delivered = async (id = 'order-1', { days = 8, items = ['P5'], payment = { '@ondc/org/buyer_app_finder_fee_type': 'percent', '@ondc/org/buyer_app_finder_fee_amount': '3' }, ...over } = {}) => {
  await add('ondc_orders', { tenant_id: 1, vendor_id: 1, ondc_order_id: id, bap_id: 'buyer.example', status: 'delivered', total_amount: 240, is_test: 0,
    payment: JSON.stringify(payment), raw_payload: JSON.stringify({ context: {}, message: { order: { id, quote: { price: { value: '240.00' } }, items: items.map(i => ({ id: i })) } } }), ...over });
  await h.pool.query('UPDATE ondc_orders SET delivered_at = NOW() - INTERVAL ? HOUR WHERE ondc_order_id = ?', [days * 24, id]);
};
const settlement = async (id = 'order-1') => (await h.pool.query('SELECT * FROM settlements WHERE ondc_order_id = ?', [id]))[0][0];
const money = s => s && [s.amount, s.commission, s.net_amount, s.refund_amount, s.adjustment_amount];
const webhook = async (event, data, over) => { assert.equal((await fake.sendWebhook(`${base}/webhooks/cottkart`, event, data, over)).status, 200); await runInbox(); };
const refund = (amount, over = {}, meta) => webhook('refund.processed', { ondc_order_id: 'order-1', amount, utr: `R${amount}`, reason: 'return', ...over }, meta);
const paid = (over = {}, meta) => webhook('settlement.paid', { vendor_id: 1, payout_id: 'PO-1', orders: [{ ondc_order_id: 'order-1', amount: 221.16 }], utr: 'UTR9', paid_at: 1796000000, ...over }, meta);
const eventStatus = async () => (await h.pool.query('SELECT status, last_error FROM cottkart_events ORDER BY id DESC LIMIT 1'))[0][0];
const api = async (path, key = 'key-1', method = 'GET') => {
  const res = await fetch(`${base}/api/v1/settlements${path}`, { method, headers: { 'x-api-key': key } });
  return path.startsWith('/report') ? res.text() : { status: res.status, ...(await res.json()) };
};

test('a settlement is made once, only after the longest return window of the order', { skip }, async () => {
  await h.pool.query("UPDATE products SET return_window = 'P10D' WHERE external_product_id = 'P6'");
  await delivered('order-1', { days: 8 });
  await delivered('order-2', { days: 8, items: ['P5', 'P6-V3'] });
  await delivered('order-3', { days: 6 });
  await Promise.all([generateDailySettlements(), generateDailySettlements()]);
  await generateDailySettlements();
  assert.equal((await h.pool.query('SELECT id FROM settlements'))[0].length, 1);
  const s = await settlement();
  assert.deepEqual(money(s), ['240.00', '7.20', '232.80', '0.00', '0.00']);
  assert.deepEqual([s.status, s.utr_number, s.settlement_date, s.vendor_id], ['pending', null, null, 1]);
  await assert.rejects(add('settlements', { tenant_id: 1, ondc_order_id: 'order-1' }), { code: 'ER_DUP_ENTRY' });
});

test('not returnable: settled at once. Window, fee or product unknown: not settled, and said so', { skip }, async t => {
  const errors = t.mock.method(require('../src/utils/logger'), 'error', () => {});
  await h.pool.query("UPDATE products SET is_returnable = 0 WHERE external_product_id = 'P6'");
  await h.pool.query("UPDATE products SET return_window = NULL WHERE external_product_id = 'P9'");
  await delivered('free', { days: 0, items: ['P6'] });
  await delivered('no-window', { items: ['P9'] });
  await delivered('no-product', { items: ['P404'] });
  await delivered('no-fee', { payment: { type: 'ON-ORDER' } });
  assert.equal(await generateDailySettlements(), 1);
  assert.deepEqual((await h.pool.query('SELECT ondc_order_id FROM settlements'))[0].map(r => r.ondc_order_id), ['free']);
  for (const id of ['no-window', 'no-product', 'no-fee']) assert.ok(errors.mock.calls.some(c => c.arguments[0].includes(`${id} (tenant 1) not settled`)), id);
});

test('certification, undelivered, returned-open and complained orders wait', { skip }, async () => {
  await delivered('test', { is_test: 1 });
  await delivered('shipped', { status: 'shipped' });
  await delivered('order-1'); await delivered('order-2');
  const back = { tenant_id: 1, ondc_order_id: 'order-1', ondc_return_id: 'r1', item_id: 'P5', qty: 1, fulfillment: '{}', status: 'return_picked', refund_amount: 100 };
  await add('ondc_returns', back);
  await add('issue_grievances', { tenant_id: 1, issue_id: 'i1', order_id: 'order-2', status: 'in_progress' });
  assert.equal(await generateDailySettlements(), 0);

  // Both close with a refund that has no refund.processed yet
  await h.pool.query("UPDATE ondc_returns SET status = 'return_delivered'");
  await h.pool.query("UPDATE issue_grievances SET status = 'resolved', resolution_action = 'REFUND', refund_amount = 40");
  assert.equal(await generateDailySettlements(), 2);
  assert.deepEqual(money(await settlement('order-1')), ['140.00', '4.20', '135.80', '100.00', '0.00']);
  assert.deepEqual(money(await settlement('order-2')), ['200.00', '6.00', '194.00', '40.00', '0.00']);

  // The refund of that return arrives: the same money, not taken off twice
  await refund(100);
  assert.deepEqual(money(await settlement('order-1')), ['140.00', '4.20', '135.80', '100.00', '0.00']);
});

test('a rejected return takes nothing off', { skip }, async () => {
  await delivered();
  await add('ondc_returns', { tenant_id: 1, ondc_order_id: 'order-1', ondc_return_id: 'r1', item_id: 'P5', qty: 1, fulfillment: '{}', status: 'return_rejected', refund_amount: 100 });
  await generateDailySettlements();
  assert.deepEqual(money(await settlement()), ['240.00', '7.20', '232.80', '0.00', '0.00']);
});

test('refunds of a cancelled part, a return and a complaint are stored once each and taken off', { skip }, async () => {
  await delivered();
  await refund(30.1, { reason: 'cancel' }, { event_id: 'e1' });
  await refund(30.1, { reason: 'cancel' }, { event_id: 'e1' });
  await refund(30.1, { reason: 'cancel' }, { event_id: 'e1-again' }); // the same transfer, sent as a new event
  await refund(20.2, { reason: 'return' });
  await generateDailySettlements();
  assert.deepEqual(money(await settlement()), ['189.70', '5.69', '184.01', '50.30', '0.00']);
  await refund(0.3, { reason: 'complaint' }); // not paid yet: the settlement follows
  assert.deepEqual(money(await settlement()), ['189.40', '5.68', '183.72', '50.60', '0.00']);
  assert.deepEqual((await h.pool.query('SELECT amount FROM ondc_refunds ORDER BY id'))[0].map(r => r.amount), ['30.10', '20.20', '0.30']);
  assert.deepEqual(heard.at(-1), ['order-1', '0.30', 'R0.3', 'complaint']);

  const { data } = await api(`/${(await settlement()).id}`);
  assert.deepEqual(data.refunds.map(r => [r.amount, r.reason]), [['30.10', 'cancel'], ['20.20', 'return'], ['0.30', 'complaint']]);
});

test('a part cancel is taken off once, before and after its refund.processed', { skip }, async () => {
  await delivered('order-1', { total_amount: 140 }); // 100.00 of 240.00 cancelled
  await generateDailySettlements();
  assert.deepEqual(money(await settlement()), ['140.00', '4.20', '135.80', '100.00', '0.00']);
  await refund(100, { reason: 'cancel' });
  assert.deepEqual(money(await settlement()), ['140.00', '4.20', '135.80', '100.00', '0.00']);
});

test('a listener that fails: the event is tried again, the refund is stored once', { skip }, async () => {
  await delivered();
  deaf = true;
  await refund(10);
  assert.equal((await eventStatus()).status, 'failed');
  deaf = false;
  await h.pool.query('UPDATE cottkart_events SET next_attempt_at = NULL');
  await runInbox();
  assert.equal((await eventStatus()).status, 'done');
  assert.equal(heard.length, 1);
  assert.equal((await h.pool.query('SELECT id FROM ondc_refunds'))[0].length, 1);
});

test('a refund without a usable amount is dead at once and stored nowhere', { skip }, async () => {
  await delivered();
  for (const amount of [undefined, 0, -5, 'abc']) {
    await refund(amount);
    assert.equal((await eventStatus()).status, 'dead', String(amount));
  }
  assert.equal((await h.pool.query('SELECT id FROM ondc_refunds'))[0].length, 0);
});

test('a fixed fee stays fixed, and a fully refunded order owes nothing', { skip }, async () => {
  await delivered('order-1', { payment: { '@ondc/org/buyer_app_finder_fee_type': 'amount', '@ondc/org/buyer_app_finder_fee_amount': '5.50' } });
  await generateDailySettlements();
  assert.deepEqual(money(await settlement()), ['240.00', '5.50', '234.50', '0.00', '0.00']);
  await refund(240);
  assert.deepEqual(money(await settlement()), ['0.00', '0.00', '0.00', '240.00', '0.00']);
});

test('settlement.paid: status, UTR and reconciliation, the tenant is told once', { skip }, async () => {
  await delivered();
  await add('webhooks', { tenant_id: 1, event: 'payment.received', url: 'http://127.0.0.1:1/hook', is_active: 1 });
  await add('settlement_reconciliation', { tenant_id: 1, ondc_order_id: 'order-1', received_amount: 232.8, recon_id: 'm1', source: 'recon' });
  await paid(); // before our own daily job: the settlement is made now
  await paid();
  const s = await settlement();
  assert.deepEqual([s.status, s.utr_number, s.settlement_id, s.paid_amount, s.net_amount, s.settlement_date.getFullYear()], ['completed', 'UTR9', 'PO-1', '221.16', '232.80', 2026]);
  assert.equal((await h.pool.query('SELECT settlement_id FROM settlement_reconciliation'))[0][0].settlement_id, s.id);
  await h.settle();
  const logs = (await h.pool.query('SELECT payload FROM webhook_logs'))[0];
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0].payload.data, { ondc_order_id: 'order-1', amount: '221.16', payout_id: 'PO-1', utr: 'UTR9', paid_at: new Date(1796000000000).toISOString() });
  assert.equal((await h.pool.query("SELECT id FROM settlement_audit_log WHERE event_type = 'settlement_paid'"))[0].length, 1);
});

test('a refund after the payout is an adjustment; the paid figures stay', { skip }, async () => {
  await delivered();
  await paid();
  await refund(100); await refund(100, {}, { event_id: 'again' });
  assert.deepEqual(money(await settlement()), ['240.00', '7.20', '232.80', '0.00', '-97.00']);
  assert.equal((await settlement()).status, 'completed');
  await refund(40);
  assert.equal((await settlement()).adjustment_amount, '-135.80');
  assert.equal(await generateDailySettlements(), 0);
});

test('a second payout for an order is refused; the other orders of a payout still go through', { skip }, async () => {
  await delivered(); await delivered('order-2');
  await paid();
  await paid({ payout_id: 'PO-2', utr: 'UTR10', orders: [{ ondc_order_id: 'order-1', amount: 1 }, { ondc_order_id: 'order-2', amount: 2 }] });
  assert.deepEqual([(await settlement()).utr_number, (await settlement('order-2')).utr_number], ['UTR9', 'UTR10']);
  const { status, last_error } = await eventStatus();
  assert.equal(status, 'dead');
  assert.match(last_error, /order-1 was already paid with payout PO-1/);
});

test('events for an order of another tenant change nothing', { skip }, async () => {
  await delivered('order-1', { tenant_id: 2, vendor_id: 20 });
  await refund(10); await paid();
  assert.equal((await h.pool.query('SELECT id FROM ondc_refunds'))[0].length, 0);
  assert.equal(await settlement(), undefined);
});

test('the whole way: confirm, deliver, window over, settled with the agreed fee', { skip }, async () => {
  await confirmLive(h.startApp());
  await updateOrderStatus('order-1', 'delivered');
  assert.equal(await generateDailySettlements(), 0);
  await h.pool.query('UPDATE ondc_orders SET delivered_at = NOW() - INTERVAL 7 DAY');
  assert.equal(await generateDailySettlements(), 1);
  assert.deepEqual(money(await settlement()), ['240.00', '7.20', '232.80', '0.00', '0.00']);
});

test('dashboard API: exact figures, only those of the own tenant', { skip }, async () => {
  await delivered('a', { total_amount: 0.1 }); await delivered('b', { total_amount: 0.2 });
  await delivered('theirs', { tenant_id: 2, vendor_id: 20 });
  await h.pool.query("INSERT INTO products (tenant_id, vendor_id, external_product_id, name, price, is_returnable) VALUES (2, 20, 'P5', 'Rice', 1, 0)");
  assert.deepEqual((await api('/generate-daily', 'key-1', 'POST')).data, { created: 2 }); // and nothing for the other tenant
  assert.equal(await settlement('theirs'), undefined);
  await settleOrder(2, 'theirs', { create: true });
  const { id } = await settlement('theirs');
  await add('settlement_reconciliation', { tenant_id: 2, vendor_id: 20, ondc_order_id: 'theirs', expected_amount: 5, received_amount: 4, recon_status: 'underpaid', recon_id: 'm', source: 'recon' });

  const mine = await api('/stats');
  assert.deepEqual([mine.data.pending_amount, mine.data.total_obligations, mine.data.completed_amount, mine.data.total_count, mine.data.recon_mismatches], ['0.29', '0.29', '0.00', 2, 0]);
  assert.deepEqual((await api('')).data.settlements.map(s => s.ondc_order_id).sort(), ['a', 'b']);
  assert.equal((await api(`/${id}`)).status, 404);
  assert.deepEqual((await api('/reconciliation')).data, []);
  assert.ok(!(await api('/report')).includes('theirs'));
  assert.ok((await api('/audit-log')).data.every(l => l.tenant_id === 1));
  const theirs = await api('', 'key-2');
  assert.deepEqual(theirs.data.settlements.map(s => [s.ondc_order_id, s.vendor_name]), [['theirs', 'Other Shop']]);
  assert.equal((await api('/stats', 'key-2')).data.recon_mismatches, 1);

  await h.pool.query('UPDATE settlements SET vendor_id = 1 WHERE id = ?', [id]); // a vendor of tenant 1
  assert.equal((await api(`/${id}`, 'key-2')).data.vendor_name, null);
});

test('a real order cannot pass for a demo one', { skip }, async () => {
  await delivered('DEMO-ORD-X');
  await generateDailySettlements();
  const { id } = await settlement('DEMO-ORD-X');
  assert.equal((await api(`/${id}/simulate-payout`, 'key-1', 'POST')).status, 400);
  await api('/demo/clean', 'key-1', 'DELETE');
  assert.equal((await settlement('DEMO-ORD-X')).status, 'pending');
});

test('paise', () => {
  assert.deepEqual(['0.10', 1.15, '-2.5', 0].map(toPaise), [10, 115, -250, 0]);
  assert.deepEqual([null, undefined, '', ' ', 'x', NaN, Infinity, true, [], 1e8].map(toPaise), Array(10).fill(null));
  assert.equal(toRupees(toPaise('0.10') + toPaise('0.20')), '0.30');
});

test('a negative payout is refused; a run that fails for an order says so in sync_logs; a formula in an id stays text', { skip }, async () => {
  await delivered();
  await paid({ orders: [{ ondc_order_id: 'order-1', amount: -5 }] });
  assert.equal((await eventStatus()).status, 'dead');
  assert.equal(await settlement(), undefined);
  await h.pool.query('DELETE FROM sync_logs');
  await delivered('=1+1'); await delivered('no-fee', { payment: {} });
  await generateDailySettlements();
  const [[log]] = await h.pool.query('SELECT * FROM sync_logs');
  assert.deepEqual([log.sync_type, log.status, log.records_synced, log.records_failed], ['settlement', 'failed', 2, 1]);
  assert.match(log.error_message, /no-fee/);
  assert.ok((await api('/report')).includes('"\'=1+1"'));
});

test('two refunds in one transfer count twice when CottKart says they are for different returns', { skip }, async () => {
  await delivered();
  await refund(50, { return_request_id: 'r1' }); await refund(50, { return_request_id: 'r2' }); await refund(50, { return_request_id: 'r2' }); await refund(50);
  assert.deepEqual((await h.pool.query('SELECT about FROM ondc_refunds ORDER BY id'))[0].map(r => r.about), ['r1', 'r2']);
});
