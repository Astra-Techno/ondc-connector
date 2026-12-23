const { skip } = require('./helpers/testDb');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startFakeCottkart } = require('./fixtures/fakeCottkart');

const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
let server, base, fake;
const health = async () => { const res = await fetch(`${base}/health`); return { status: res.status, body: await res.json() }; };
const nextMinute = () => { skew += 61 * 1000; };

before(async () => {
  if (skip) return;
  await h.seed();
  process.env.ONDC_ENV = 'preprod';
  fake = await startFakeCottkart();
  server = require('../server').listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await fake?.close(); await h.pool.end(); });

test('reports the database and both backlogs next to the old fields', { skip }, async () => {
  await h.pool.query(`INSERT INTO cottkart_events (tenant_id, event_id, event, payload, status) VALUES
    (1, 'a', 'x', '{}', 'received'), (1, 'b', 'x', '{}', 'failed'), (1, 'c', 'x', '{}', 'done'), (1, 'd', 'x', '{}', 'dead')`);
  await h.pool.query("INSERT INTO cottkart_outbox (tenant_id, kind, ondc_ref, dedupe_key, status) VALUES (1, 'cancel', 'o', '1', 'pending'), (1, 'cancel', 'o', '2', 'done')");
  const { status, body } = await health();
  assert.equal(status, 200);
  for (const field of ['status', 'service', 'version', 'commit', 'subscriber_id', 'env', 'observability', 'timestamp']) assert.ok(body[field], field);
  assert.deepEqual([body.status, body.database, body.cottkart, body.webhook_backlog, body.outbox_backlog], ['ok', 'ok', 'not_configured', 2, 1]);
});

test('CottKart is asked once a minute; when it is down the answer is still 200', { skip }, async () => {
  await h.linkCottkart(fake);
  nextMinute();
  const answers = await Promise.all([health(), health(), health()]);
  assert.deepEqual(answers.map(a => a.body.cottkart), ['ok', 'ok', 'ok']);
  await health();
  assert.equal(fake.calls.length, 1);
  for (let i = 0; i < 3; i++) fake.next('A1', { status: 500 });
  nextMinute();
  const { status, body } = await health();
  assert.deepEqual([status, body.status, body.cottkart], [200, 'ok', 'unreachable']);
});

test('database down: 503, without the error text', { skip }, async () => {
  const query = h.pool.query;
  h.pool.query = async () => { throw new Error("Access denied for user 'root'"); };
  const { status, body } = await health();
  h.pool.query = query;
  assert.equal(status, 503);
  assert.deepEqual([body.database, body.webhook_backlog, body.service], ['down', null, 'ONDC Connector']);
  assert.ok(!JSON.stringify(body).includes('root'));
  assert.equal((await health()).status, 200);
});
