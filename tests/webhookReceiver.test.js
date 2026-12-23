const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const h = require('./helpers/ondcApp');
const { startFakeCottkart } = require('./fixtures/fakeCottkart');
const { onEvent } = require('../src/services/cottkart/events');
const { runInbox, requeueUnhandled } = require('../src/services/cottkart/inbox');

let fake, server, url;
let handled = [];      // what the test handlers saw, in order
let failing = new Set(); // order ids whose handler throws
const at = second => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const send = (event, data, over) => fake.sendWebhook(url, event, data, over);
const rows = async () => (await h.pool.query('SELECT * FROM cottkart_events ORDER BY id'))[0];
const row = async id => (await rows()).find(r => r.event_id === id);
const letTimePass = () => h.pool.query('UPDATE cottkart_events SET next_attempt_at = NOW() - INTERVAL 1 SECOND WHERE next_attempt_at IS NOT NULL');
// A raw request with a correct signature over whatever bytes we send
const post = (raw, headers = {}) => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto.createHmac('sha256', fake.secret).update(`${timestamp}.${raw ?? ''}`).digest('hex');
  return fetch(url, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-Tenant-Key': 't',
    'X-CottKart-Timestamp': timestamp, 'X-CottKart-Signature': `sha256=${signature}`, ...headers } });
};

before(async () => {
  if (skip) return;
  await h.seed();
  fake = await startFakeCottkart();
  await h.linkCottkart(fake);
  server = require('../server').listen(0);
  url = `http://127.0.0.1:${server.address().port}/webhooks/cottkart`;
  onEvent('order.test', async data => {
    if (failing.has(data.cottkart_order_id)) throw new Error('no luck');
    handled.push(`${data.cottkart_order_id}:${data.n}`);
  });
  onEvent('stock.changed', async (data, meta) => { handled.push([data.stock, meta]); });
});
beforeEach(async () => { if (!skip) await h.pool.query('DELETE FROM cottkart_events'); handled = []; failing = new Set(); });
after(async () => { server?.close(); await fake?.close(); await h.pool.end(); });

test('a signed event is stored and answered at once, and handled later with its meta data', { skip }, async () => {
  const res = await send('stock.changed', { product_id: 10, variant_id: 3, stock: 0 }, { event_id: 'e1', entity_updated_at: at(1) });
  assert.equal(res.status, 200);
  assert.equal(handled.length, 0);
  const stored = await row('e1');
  assert.deepEqual([stored.status, stored.entity_type, stored.entity_id, stored.entity_updated_at.toISOString()], ['received', 'stock', '10-3', at(1)]);
  await runInbox();
  assert.equal((await row('e1')).status, 'done');
  assert.equal(handled[0][0], 0);
  assert.deepEqual([handled[0][1].tenantId, handled[0][1].event_id, handled[0][1].event, handled[0][1].entity_updated_at], [1, 'e1', 'stock.changed', at(1)]);
});

test('unknown tenant, tenant without settings and bad signature get the same 401', { skip }, async () => {
  await h.pool.query("INSERT INTO tenants (id, name, slug, status) VALUES (2, 'Bare', 'bare', 'active')");
  const answers = await Promise.all([
    send('order.test', {}, { tenantKey: 'nobody' }), send('order.test', {}, { tenantKey: 'bare' }),
    send('order.test', {}, { signature: `sha256=${'0'.repeat(64)}` }), send('order.test', {}, { signature: 'x' }),
    send('order.test', {}, { timestamp: String(Math.floor(Date.now() / 1000) - 301) }),
    send('order.test', {}, { timestamp: String(Math.floor(Date.now() / 1000) + 310) }), send('order.test', {}, { timestamp: 'soon' }),
    fetch(url, { method: 'POST' }),
  ]);
  for (const res of answers) assert.deepEqual([res.status, await res.text()], [401, '{"error":"Unauthorized"}']);
  assert.equal((await rows()).length, 0);
});

test('a tampered body is refused', { skip }, async () => {
  const raw = JSON.stringify({ event_id: 'e', event: 'order.test', data: {} });
  const signature = crypto.createHmac('sha256', fake.secret).update(`1.${raw}`).digest('hex');
  assert.equal((await post(raw, { 'X-CottKart-Signature': `sha256=${signature}` })).status, 401);
});

test('broken JSON, missing fields and oversized values are 4xx, never 500', { skip }, async () => {
  const body = over => JSON.stringify({ event_id: 'e', event: 'order.test', data: {}, ...over });
  for (const [raw, want, headers] of [
    ['{"event_id":', 400], ['', 400, { 'Content-Type': 'application/json' }], ['[]', 400], ['{}', 400], [body({ data: null }), 400], [body({ data: [1] }), 400],
    [body({ event_id: 7 }), 400], [body({ event_id: 'x'.repeat(101) }), 400], [body({ event: 'x'.repeat(61) }), 400],
    [body({ data: { cottkart_order_id: 'x'.repeat(256) } }), 413], [body({ data: { blob: 'x'.repeat(1024 * 1024) } }), 413],
    [body({ data: { blob: 'x'.repeat(11 * 1024 * 1024) } }), 413],
  ]) {
    const status = (await post(raw, headers)).status;
    // An empty body leaves nothing to check the signature against, so it may also be a 401
    assert.ok(status === want || (raw === '' && status === 401), `${raw.slice(0, 40)} → ${status}`);
  }
  assert.equal((await post(body({ event_id: 'odd', entity_updated_at: 'yesterday-ish', data: { cottkart_order_id: { a: 1 } } }))).status, 200);
  assert.equal((await row('odd')).entity_id, null);
  assert.equal((await rows()).length, 1);
});

test('the same event twice is stored once, even when the unsigned id header changes', { skip }, async () => {
  const raw = JSON.stringify({ event_id: 'dup', event: 'order.test', data: { cottkart_order_id: 'A', n: 1 } });
  assert.deepEqual(await (await post(raw)).json(), { received: true });
  const again = await post(raw, { 'X-CottKart-Event-Id': 'other' });
  assert.deepEqual([again.status, await again.json()], [200, { duplicate: true }]);
  await runInbox();
  assert.deepEqual(handled, ['A:1']);
});

test('database down: 503, so CottKart sends it again', { skip }, async () => {
  const query = h.pool.query;
  h.pool.query = async () => { throw new Error('ECONNREFUSED'); };
  try { assert.equal((await send('order.test', {})).status, 503); } finally { h.pool.query = query; }
});

test('an older stock event is skipped, an older order event is not', { skip }, async () => {
  await send('stock.changed', { product_id: 1, stock: 5 }, { event_id: 'new', entity_updated_at: at(20) });
  await send('order.test', { cottkart_order_id: 'A', n: 2 }, { entity_updated_at: at(20) });
  await runInbox();
  await send('stock.changed', { product_id: 1, stock: 9 }, { event_id: 'old', entity_updated_at: at(10) });
  await send('stock.changed', { product_id: 2, stock: 7 }, { event_id: 'other', entity_updated_at: at(10) });
  await send('order.test', { cottkart_order_id: 'A', n: 1 }, { entity_updated_at: at(10) });
  handled = [];
  await runInbox();
  assert.equal((await row('old')).status, 'skipped_stale');
  assert.equal((await row('other')).status, 'done');
  assert.deepEqual(handled.map(x => x[0]?.length ? x : x[0]).sort(), [7, 'A:1'].sort());
});

test('retries after 1, 5, 15, 60 and 360 minutes, then dead', { skip }, async () => {
  failing.add('A');
  await send('order.test', { cottkart_order_id: 'A', n: 1 }, { event_id: 'e' });
  for (const minutes of [1, 5, 15, 60, 360]) {
    await runInbox();
    await runInbox(); // not due yet, so this one does nothing
    const [[r]] = await h.pool.query('SELECT status, last_error, TIMESTAMPDIFF(SECOND, NOW(), next_attempt_at) AS wait FROM cottkart_events');
    assert.equal(r.status, 'failed');
    assert.equal(r.last_error, 'no luck');
    assert.ok(Math.abs(r.wait - minutes * 60) < 10, `${r.wait} s, expected ${minutes} min`);
    await letTimePass();
  }
  await runInbox();
  const last = await row('e');
  assert.deepEqual([last.status, last.attempts], ['dead', 6]);
});

test('a failing event holds back its own order only, until it is done or dead', { skip }, async () => {
  failing.add('A');
  await send('order.test', { cottkart_order_id: 'A', n: 2 }, { entity_updated_at: at(2) }); // arrives out of order
  await send('order.test', { cottkart_order_id: 'A', n: 1 }, { entity_updated_at: at(1) });
  await send('order.test', { cottkart_order_id: 'B', n: 1 }, { entity_updated_at: at(3) });
  await runInbox();
  assert.deepEqual(handled, ['B:1']);
  failing.clear();
  await runInbox();
  assert.deepEqual(handled, ['B:1']); // A:1 waits for its retry, A:2 waits for A:1
  await letTimePass();
  await runInbox();
  assert.deepEqual(handled, ['B:1', 'A:1', 'A:2']);
});

test('two workers at once handle every event once and in order', { skip }, async () => {
  for (let n = 1; n <= 5; n++) for (const id of ['A', 'B']) await send('order.test', { cottkart_order_id: id, n }, { entity_updated_at: at(n) });
  await Promise.all([runInbox(), runInbox(), runInbox()]);
  for (const id of ['A', 'B']) assert.deepEqual(handled.filter(x => x[0] === id), [1, 2, 3, 4, 5].map(n => `${id}:${n}`));
});

test('an event left in processing by a crash is handled after its lease', { skip }, async () => {
  await send('order.test', { cottkart_order_id: 'A', n: 1 }, { event_id: 'e1', entity_updated_at: at(1) });
  await send('order.test', { cottkart_order_id: 'A', n: 2 }, { entity_updated_at: at(2) });
  await h.pool.query("UPDATE cottkart_events SET status = 'processing', attempts = 1, next_attempt_at = NOW() + INTERVAL 5 MINUTE WHERE event_id = 'e1'");
  await runInbox();
  assert.deepEqual(handled, []); // maybe another worker is still busy with it
  await letTimePass();
  await runInbox();
  assert.deepEqual(handled, ['A:1', 'A:2']);
  // An event that stops the server every time ends as dead
  await h.pool.query("UPDATE cottkart_events SET status = 'processing', attempts = 6, next_attempt_at = NOW() - INTERVAL 1 MINUTE WHERE event_id = 'e1'");
  await runInbox();
  assert.equal((await row('e1')).status, 'dead');
});

test('an event without a handler is dead and visible, blocks nothing, and runs once the handler exists', { skip }, async () => {
  await send('order.unheard_of', { cottkart_order_id: 'A' }, { event_id: 'u', entity_updated_at: at(1) });
  await send('order.test', { cottkart_order_id: 'A', n: 2 }, { entity_updated_at: at(2) });
  await runInbox();
  assert.deepEqual([(await row('u')).status, (await row('u')).last_error], ['dead', 'no handler for this event']);
  assert.deepEqual(handled, ['A:2']);
  await requeueUnhandled();
  assert.equal((await row('u')).status, 'dead');
  onEvent('order.unheard_of', async () => { handled.push('late'); });
  await requeueUnhandled();
  await runInbox();
  assert.deepEqual([(await row('u')).status, handled.at(-1)], ['done', 'late']);
});
