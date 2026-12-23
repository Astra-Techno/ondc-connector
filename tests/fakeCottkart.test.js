'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { startFakeCottkart } = require('./fixtures/fakeCottkart');

const setup = async (t) => {
  const fake = await startFakeCottkart();
  t.after(fake.close);
  const call = async (method, path, body, options = {}) => {
    const raw = body ? JSON.stringify(body) : '';
    const url = new URL(fake.baseUrl + path);
    const res = await fetch(url, { method, body: raw || undefined, headers: fake.headers(method, url.pathname + url.search, raw), ...options });
    return { status: res.status, body: await res.json() };
  };
  return { fake, call };
};
const order = (id, qty = 2) => ({ ondc_order_id: id, quote_total: 540, items: [{ product_id: 10, variant_id: null, qty }] });

test('every read call answers, and unsigned calls are refused', async (t) => {
  const { fake, call } = await setup(t);
  for (const path of ['/vendors?page=1', '/vendors/1', '/products?include_deleted=1', '/products/10', '/products/10/readiness', '/stock', '/categories/ondc-map'])
    assert.equal((await call('GET', path)).status, 200, path);
  assert.deepEqual(fake.calls.map((c) => c.name), ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7']);
  assert.equal((await fetch(`${fake.baseUrl}/vendors`)).status, 401);
});

test('order is held once, released, cancelled before shipping and refused after', async (t) => {
  const { fake, call } = await setup(t);
  assert.equal((await call('POST', '/quote', { items: order('o1').items })).body.total, 540);
  const held = (await call('POST', '/orders', order('o1'))).body;
  assert.equal(held.status, 'on_hold');
  assert.equal((await call('POST', '/orders', order('o1'))).body.cottkart_order_id, held.cottkart_order_id);
  assert.equal(fake.products[0].stock, 3);
  assert.equal((await call('POST', '/orders', order('o2', 9))).body.status, 'rejected');
  const path = `/orders/${held.cottkart_order_id}`;
  assert.equal((await call('POST', `${path}/release`, { ondc_order_id: 'o1' })).body.status, 'confirmed');
  assert.equal((await call('GET', path)).body.status, 'confirmed');
  assert.equal((await call('GET', `${path}/tracking`)).status, 200);
  fake.orders.get('o1').status = 'picked_up';
  assert.equal((await call('POST', `${path}/cancel`, {})).body.accepted, false);
  fake.orders.get('o1').status = 'confirmed';
  assert.equal((await call('POST', `${path}/cancel`, {})).body.accepted, true);
  assert.equal((await call('POST', `${path}/returns`, {})).body.status, 'pending');
  assert.equal((await call('POST', '/complaints', { ondc_issue_id: 'i1' })).body.status, 'open');
  assert.equal((await call('POST', '/complaints/C-i1/messages', {})).body.ok, true);
  assert.equal((await call('POST', '/settlements', { bap_amount: 540 })).body.matched, true);
});

test('failures and timeouts can be queued', async (t) => {
  const { fake, call } = await setup(t);
  fake.next('B2', { status: 500 });
  fake.next('B2', { hang: true });
  assert.equal((await call('POST', '/orders', order('o1'))).status, 500);
  await assert.rejects(call('POST', '/orders', order('o1'), { signal: AbortSignal.timeout(100) }));
  assert.equal((await call('POST', '/orders', order('o1'))).body.status, 'on_hold');
});

test('webhooks are signed over timestamp and raw body', async (t) => {
  const { fake } = await setup(t);
  let got;
  const receiver = http.createServer(async (req, res) => { let raw = ''; for await (const c of req) raw += c; got = { raw, h: req.headers }; res.end('{}'); });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => { receiver.close(); receiver.closeAllConnections(); });
  await fake.sendWebhook(`http://127.0.0.1:${receiver.address().port}/`, 'stock.changed', { product_id: 10, stock: 0 }, { event_id: 'evt_1' });
  const mac = crypto.createHmac('sha256', fake.secret).update(`${got.h['x-cottkart-timestamp']}.${got.raw}`).digest('hex');
  assert.equal(got.h['x-cottkart-signature'], `sha256=${mac}`);
  assert.equal(JSON.parse(got.raw).event_id, 'evt_1');
});
