const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dns = require('node:dns');
const http = require('node:http');
const h = require('./helpers/ondcApp');
const { startLive, confirmLive } = require('./helpers/liveOrder');
const address = require('../src/utils/internalAddress');
const { emitTenantEvent, retryTenantWebhooks } = require('../src/services/tenantWebhooks');
const { updateOrderStatus } = require('../src/services/ondc/order.service');
const { createWebhook } = require('../src/controllers/webhook.controller');

const real = { isInternal: address.isInternal, isInternalHost: address.isInternalHost };
const realLookup = dns.lookup;
const got = [];
let server, port, answer, fake;
const logs = async () => (await h.pool.query('SELECT * FROM webhook_logs ORDER BY id'))[0];
const age = minutes => h.pool.query('UPDATE webhook_logs SET created_at = NOW() - INTERVAL ? MINUTE', [minutes]);
const hook = (event, { secret = 's3cret', url = `http://127.0.0.1:${port}/hook` } = {}) =>
  h.pool.query('INSERT INTO webhooks (tenant_id, event, url, secret) VALUES (1, ?, ?, ?)', [event, url, secret]);

before(async () => {
  server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    got.push({ path: req.url, headers: req.headers, raw, body: raw && JSON.parse(raw) });
    const { status, location } = answer(req);
    if (status) res.writeHead(status, location ? { location } : {}).end(status === 204 ? undefined : 'answer');
  }).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  port = server.address().port;
  if (!skip) fake = await startLive();
});
beforeEach(async () => {
  Object.assign(address, { isInternal: () => false, isInternalHost: () => false }); // the receiver of these tests is local
  dns.lookup = realLookup;
  answer = () => ({ status: 200 });
  got.length = 0;
  if (skip) return;
  h.reset();
  for (const t of ['webhooks', 'issue_grievances', 'ondc_order_events', 'ondc_orders']) await h.pool.query(`DELETE FROM ${t}`);
});
after(async () => { server.close(); server.closeAllConnections(); await fake?.close(); await h.pool.end(); });

test('signed delivery: the HMAC covers timestamp and body, the secret itself is not sent', { skip }, async () => {
  await hook('payment.received');
  await hook('payment.received', { secret: null });
  await hook('order.returned');
  await emitTenantEvent(1, 'payment.received', { ondc_order_id: 'o1', amount: '10.00' });
  assert.equal(got.length, 2);
  const signed = got.find(g => g.headers['x-signature']), unsigned = got.find(g => !g.headers['x-signature']);
  assert.ok(Math.abs(Date.now() / 1000 - Number(signed.headers['x-timestamp'])) < 5);
  assert.equal(signed.headers['x-signature'],
    `sha256=${crypto.createHmac('sha256', 's3cret').update(`${signed.headers['x-timestamp']}.${signed.raw}`).digest('hex')}`);
  assert.ok(!JSON.stringify(got).includes('s3cret'));
  assert.deepEqual([unsigned.body.event, unsigned.body.data], ['payment.received', { ondc_order_id: 'o1', amount: '10.00' }]);
  assert.deepEqual((await logs()).map(l => [l.status, l.attempts, l.response_code]), [['success', 1, 200], ['success', 1, 200]]);
});

test('a failed delivery is retried when due, with the same id, until it works', { skip }, async () => {
  await hook('order.returned');
  answer = () => ({ status: 500 });
  await emitTenantEvent(1, 'order.returned', { ondc_order_id: 'o1' });
  await retryTenantWebhooks();
  assert.equal(got.length, 1);
  await age(1);
  await retryTenantWebhooks(); await retryTenantWebhooks();
  assert.equal(got.length, 2);
  answer = () => ({ status: 204 });
  await age(6);
  await retryTenantWebhooks(); await retryTenantWebhooks();
  assert.equal(got.length, 3);
  assert.match(got[0].body.id, /^[0-9a-f]{32}$/);
  assert.deepEqual(got[2].body, got[0].body);
  assert.deepEqual((await logs()).map(l => [l.status, l.attempts, l.response_code]), [['success', 3, 204]]);
});

test('given up after 6 attempts; rows from the old code are left alone; a crash before the first attempt is repaired', { skip }, async () => {
  await hook('order.returned');
  answer = () => ({ status: 500 });
  await emitTenantEvent(1, 'order.returned', { ondc_order_id: 'o1' });
  await age(600);
  for (let i = 0; i < 9; i++) await retryTenantWebhooks();
  assert.equal(got.length, 6);
  await h.pool.query("UPDATE webhook_logs SET attempts = 1, payload = JSON_REMOVE(payload, '$.id')");
  await retryTenantWebhooks();
  assert.equal(got.length, 6);
  await h.pool.query("UPDATE webhook_logs SET attempts = 0, payload = JSON_SET(payload, '$.id', 'x')");
  await Promise.all([retryTenantWebhooks(), retryTenantWebhooks()]);
  assert.equal(got.length, 7);
});

test('the same event twice is sent once; no webhook and an unknown event do not throw', { skip }, async () => {
  await hook('order.returned');
  await emitTenantEvent(1, 'order.returned', { ondc_order_id: 'o1', ondc_return_id: 'r1' });
  await emitTenantEvent(1, 'order.returned', { ondc_order_id: 'o1', ondc_return_id: 'r1' });
  await emitTenantEvent(1, 'order.returned', { ondc_order_id: 'o1', ondc_return_id: 'r2' });
  await emitTenantEvent(1, 'order.cancelled', {});
  await emitTenantEvent(1, 'nonsense', {});
  assert.deepEqual(got.map(g => g.body.order.ondc_return_id), ['r1', 'r2']);
});

test('a receiver that does not answer is cut off after 10 seconds', { skip }, async () => {
  await hook('order.returned');
  answer = () => ({});
  const timeout = AbortSignal.timeout;
  let asked;
  AbortSignal.timeout = ms => { asked = ms; return timeout.call(AbortSignal, 50); };
  await emitTenantEvent(1, 'order.returned', { ondc_order_id: 'o1' });
  AbortSignal.timeout = timeout;
  assert.equal(asked, 10000);
  assert.deepEqual((await logs()).map(l => [l.status, l.response_code]), [['failed', null]]);
});

test('order.confirmed goes out for live and certification orders, order.cancelled once and only for live ones', { skip }, async () => {
  await hook('order.confirmed'); await hook('order.cancelled');
  const app = h.startApp();
  await confirmLive(app);
  await h.settle();
  await h.call(app.handleConfirm, { order: h.order({ id: 'wb-1' }) }, h.context({ bap_id: 'pramaan.ondc.org', transaction_id: 'txn-wb' }));
  assert.deepEqual(got.map(g => [g.body.event, g.body.order.ondc_order_id, g.body.order.status]),
    [['order.confirmed', 'order-1', 'confirmed'], ['order.confirmed', 'wb-1', 'confirmed']]);
  assert.equal(got[0].body.order.buyer.name, 'Asha');
  got.length = 0;
  await updateOrderStatus('order-1', 'packed');
  await Promise.all([updateOrderStatus('order-1', 'cancelled', { source: 'cottkart' }), updateOrderStatus('order-1', 'cancelled')]);
  await updateOrderStatus('wb-1', 'cancelled');
  await h.settle();
  assert.equal(got.length, 1);
  const { order } = got[0].body;
  assert.deepEqual([got[0].body.event, order.ondc_order_id, order.transaction_id, order.status, order.previous_status],
    ['order.cancelled', 'order-1', 'txn-1', 'cancelled', 'packed']);
});

test('igm.raised once per live complaint, without the buyer details', { skip }, async () => {
  Object.assign(process.env, { SUPPORT_PHONE: '8000000001', SUPPORT_EMAIL: 'help@shop.example', GRO_PHONE: '8000000002', GRO_EMAIL: 'gro@shop.example' });
  await hook('igm.raised');
  const app = h.startApp();
  await confirmLive(app);
  await h.settle();
  const issue = id => ({ issue: { id, status: 'OPEN', issue_type: 'ISSUE', category: 'ITEM', sub_category: 'ITM02', order_details: { id: 'order-1' },
    complainant_info: { person: { name: 'Asha' }, contact: { phone: '9000000000' } }, description: { short_desc: 'broken' } } });
  await h.call(app.handleIssue, issue('i1'));
  await h.call(app.handleIssue, issue('i1'));
  await h.call(app.handleIssue, issue('i2'), h.context({ bap_id: 'pramaan.ondc.org' }));
  assert.equal(got.length, 1);
  assert.equal(got[0].body.event, 'igm.raised');
  assert.deepEqual([got[0].body.data.issue_id, got[0].body.data.ondc_order_id, got[0].body.data.category], ['i1', 'order-1', 'ITEM']);
  assert.ok(!/Asha|9000000000/.test(got[0].raw));
});

test('internal addresses are never called, whatever name they hide behind, and redirects are not followed', { skip }, async () => {
  Object.assign(address, real);
  dns.lookup = (host, options, done) => done(null, [{ address: '127.0.0.1', family: 4 }]);
  for (const host of ['127.0.0.1', '2130706433', 'localhost', '[::ffff:127.0.0.1]', 'shop.example']) {
    await h.pool.query('DELETE FROM webhooks');
    await hook('order.returned', { url: `http://${host}:${port}/hook` });
    await emitTenantEvent(1, 'order.returned', { ondc_order_id: host });
    assert.deepEqual((await logs()).map(l => [l.status, l.attempts, l.response_code]), [['failed', 1, null]], host);
  }
  assert.equal(got.length, 0);

  // The same name is called once its address counts as public, so it was the address check that stopped it
  Object.assign(address, { isInternal: () => false });
  await emitTenantEvent(1, 'order.returned', { ondc_order_id: 'allowed' });
  assert.deepEqual(got.map(g => g.path), ['/hook']);

  answer = () => ({ status: 302, location: `http://shop.example:${port}/elsewhere` });
  await emitTenantEvent(1, 'order.returned', { ondc_order_id: 'redirected' });
  assert.deepEqual(got.map(g => g.path), ['/hook', '/hook']);
  assert.deepEqual((await logs()).map(l => [l.status, l.response_code]), [['failed', null], ['success', 200], ['failed', 302]]);
});

test('creating a webhook refuses addresses that can never work', { skip }, async () => {
  Object.assign(address, real);
  const create = async url => {
    const res = { status(code) { this.code = code; return this; }, json() { return this; } };
    await createWebhook({ tenant: { id: 1 }, body: { event: 'igm.raised', url } }, res);
    return res.code;
  };
  for (const url of [undefined, 'nonsense', 'ftp://shop.example/', 'http://localhost:4000/', 'http://10.0.0.5/', 'http://[::1]/']) {
    assert.equal(await create(url), 400, url);
  }
  assert.equal(await create('https://shop.example/hook'), 201);
});
