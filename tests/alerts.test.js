const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const axios = require('axios');
const h = require('./helpers/ondcApp');
const { startFakeCottkart } = require('./fixtures/fakeCottkart');
const logger = require('../src/utils/logger');
const { alert } = require('../src/services/alerts');
const { runAlertChecks } = require('../src/jobs/alerts.job');
const { pushTxnLog } = require('../src/services/ondc/logPublisher.service');

const MINUTE = 60 * 1000, HOUR = 60 * MINUTE;
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;

let target, answer = 200;
const texts = [], logged = [];
logger.error = line => { logged.push(line); return logger; };

before(async () => {
  target = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (answer === 200) texts.push(JSON.parse(raw).text);
    res.writeHead(answer).end();
  }).listen(0, '127.0.0.1');
  await new Promise(r => target.once('listening', r));
  if (!skip) await h.seed();
});
beforeEach(async () => {
  process.env.ALERT_WEBHOOK_URL = `http://127.0.0.1:${target.address().port}/hook`;
  answer = 200;
  skew += 2 * HOUR; // every test may send each key again
  if (!skip) {
    for (const t of ['cottkart_events', 'cottkart_outbox', 'sync_logs', 'issue_grievances', 'ondc_order_events', 'ondc_orders']) await h.pool.query(`DELETE FROM ${t}`);
    await runAlertChecks(); // forgets what earlier tests reported
  }
  texts.length = logged.length = 0;
});
after(async () => { target.close(); target.closeAllConnections(); await h.pool.end(); });

const deadEvent = event => h.pool.query(`INSERT INTO cottkart_events (tenant_id, event_id, event, payload, status, last_error, processed_at)
  VALUES (1, UUID(), ?, '{"phone":"9876501234"}', 'dead', 'bad phone 9876501234', NOW())`, [event]);
const outbox = (status, n = 1) => h.pool.query('INSERT INTO cottkart_outbox (tenant_id, kind, ondc_ref, dedupe_key, status) VALUES ?',
  [Array.from({ length: n }, (_, i) => [1, 'cancel', 'order-7', `${status}${i}`, status])]);

test('alert: every call is logged, the target gets each key once per hour', async () => {
  assert.equal(await alert('a', 'first'), true);
  assert.equal(await alert('a', 'second'), false);
  assert.equal(await alert('b', 'other key'), true);
  skew += HOUR;
  assert.equal(await alert('a', 'third'), true);
  assert.deepEqual(texts, ['[ONDC connector] first', '[ONDC connector] other key', '[ONDC connector] third']);
  assert.equal(logged.filter(l => l.startsWith('ALERT')).length, 4);
});

test('alert: a broken target never breaks the caller and does not use up the hour; without a target the log is enough', async () => {
  answer = 500;
  assert.equal(await alert('broken', 'x'), false);
  for (const url of ['http://127.0.0.1:1/secret-path', 'not a url secret-path']) {
    process.env.ALERT_WEBHOOK_URL = url;
    assert.equal(await alert('broken', 'x'), false);
  }
  assert.ok(!logged.join().includes('secret-path'));
  process.env.ALERT_WEBHOOK_URL = `http://127.0.0.1:${target.address().port}/hook`;
  answer = 200;
  assert.equal(await alert('broken', 'x'), true);
  delete process.env.ALERT_WEBHOOK_URL;
  assert.equal(await alert('broken', 'y'), true);
  assert.equal(texts.length, 1);
});

test('dead rows are reported once, never again; a new one is, without buyer data', { skip }, async () => {
  await deadEvent('order.cancelled');
  await outbox('dead');
  await runAlertChecks();
  assert.equal(texts.length, 2);
  assert.match(texts[0], /\] 1 CottKart webhook.*order\.cancelled \(tenant 1\)/);
  assert.match(texts[1], /cancel for order-7/);
  for (let i = 0; i < 3; i++) { skew += 2 * HOUR; await runAlertChecks(); }
  assert.equal(texts.length, 2);
  await deadEvent('stock.changed');
  await runAlertChecks();
  assert.equal(texts.length, 3);
  assert.match(texts[2], /\] 1 CottKart webhook.*stock\.changed/);
  assert.ok(!texts[2].includes('order.cancelled'));
  assert.ok(![...texts, ...logged].join().includes('9876501234'));
});

test('a row that dies inside the quiet hour, or while the target is down, is reported afterwards', { skip }, async () => {
  await deadEvent('order.cancelled');
  await runAlertChecks();
  await deadEvent('return.status_changed');
  skew += 5 * MINUTE; await runAlertChecks();
  assert.equal(texts.length, 1);
  skew += HOUR; answer = 503; await runAlertChecks();
  assert.equal(texts.length, 1);
  skew += 5 * MINUTE; answer = 200; await runAlertChecks();
  assert.equal(texts.length, 2);
  assert.ok(texts[1].includes('return.status_changed') && !texts[1].includes('order.cancelled'));
});

test('outbox backlog: above 50 only, and again after it was gone', { skip }, async () => {
  await outbox('pending', 50);
  await runAlertChecks();
  assert.equal(texts.length, 0);
  await outbox('processing');
  for (let i = 0; i < 2; i++) { await runAlertChecks(); skew += 2 * HOUR; }
  assert.equal(texts.length, 1);
  assert.match(texts[0], /51 in cottkart_outbox/);
  await h.pool.query("UPDATE cottkart_outbox SET status = 'done' WHERE status = 'processing'");
  await runAlertChecks();
  await h.pool.query("UPDATE cottkart_outbox SET status = 'pending' WHERE status = 'done'");
  await runAlertChecks();
  assert.equal(texts.length, 2);
});

test('sync: a job that keeps failing is one alert; one that recovered is none', { skip }, async () => {
  const run = (type, status) => h.pool.query('INSERT INTO sync_logs (tenant_id, sync_type, status) VALUES (1, ?, ?)', [type, status]);
  await run('vendor', 'failed'); await run('vendor', 'success'); await run('catalog', 'failed');
  await runAlertChecks();
  assert.equal(texts.length, 1);
  assert.ok(texts[0].includes('catalog of tenant 1') && !texts[0].includes('vendor'));
  await run('catalog', 'failed'); await run('catalog', 'pending');
  skew += 2 * HOUR; await runAlertChecks();
  assert.equal(texts.length, 1);
  await run('catalog', 'success'); await runAlertChecks();
  await run('catalog', 'failed'); await runAlertChecks();
  assert.equal(texts.length, 2);
});

test('igmSlaWatcher: near and past limits each alert once, nothing is changed; answered, far and test complaints do not', { skip }, async () => {
  const issue = (id, status, response, resolution, order = 'live') => h.pool.query(
    `INSERT INTO issue_grievances (tenant_id, issue_id, order_id, status, complainant_phone, expected_response_by, expected_resolution_by)
     VALUES (1, ?, ?, ?, '9876501234', NOW() + INTERVAL ? MINUTE, NOW() + INTERVAL ? MINUTE)`, [id, order, status, response, resolution]);
  await h.pool.query("INSERT INTO ondc_orders (tenant_id, ondc_order_id, is_test) VALUES (1, 'live', 0), (1, 'wb', 1)");
  await issue('near', 'open', 20, 600);
  await issue('answered', 'in_progress', -20, 600);
  await issue('late', 'in_progress', -600, -5);
  await issue('far', 'open', 300, 600);
  await issue('closed', 'closed', -20, -20);
  await issue('test', 'open', 1, 1, 'wb');
  const all = async () => JSON.stringify((await h.pool.query('SELECT * FROM issue_grievances ORDER BY id'))[0]);
  const stored = await all();
  await runAlertChecks();
  assert.equal(texts.length, 1);
  assert.match(texts[0], /\] 2 complaint.*: late resolution overdue \(tenant 1\); near response due soon \(tenant 1\)$/);
  assert.equal(await all(), stored);
  skew += 2 * HOUR; await runAlertChecks();
  assert.equal(texts.length, 1);
  await h.pool.query("UPDATE issue_grievances SET expected_response_by = NOW() - INTERVAL 1 MINUTE WHERE issue_id = 'near'");
  await runAlertChecks();
  assert.match(texts[1], /\] 1 complaint.*near response overdue/);
});

test('callbacks the buyer app refused or never answered', { skip }, async () => {
  await h.pool.query(`INSERT INTO ondc_order_events (ondc_order_id, from_status, to_status, source, callback) VALUES
    ('o1', 'confirmed', 'packed', 'cottkart', 'nacked'), ('o2', 'confirmed', 'packed', 'cottkart', 'failed'),
    ('o3', 'confirmed', 'packed', 'cottkart', 'sent'), ('o4', 'confirmed', 'packed', 'cottkart', 'pending')`);
  await runAlertChecks();
  skew += 2 * HOUR; await runAlertChecks();
  assert.equal(texts.length, 1);
  assert.match(texts[0], /2 order update.*order o1 packed: refused; order o2 packed: no answer$/);
});

test('CottKart unreachable: after 5 minutes, not before; once; and again after it recovered', { skip }, async () => {
  const fake = await startFakeCottkart();
  await h.linkCottkart(fake);
  const down = () => { for (let i = 0; i < 3; i++) fake.next('A1', { status: 503 }); };
  const run = async minutes => { skew += minutes * MINUTE; await runAlertChecks(); };
  await run(5);
  assert.deepEqual(fake.calls.map(c => [c.name, c.path.split('?')[1]]), [['A1', 'page=1&per_page=1']]);
  down(); await run(5);
  assert.equal(texts.length, 0);
  down(); await run(5);
  assert.equal(texts.length, 1);
  assert.match(texts[0], /5 minutes: tenant 1: HTTP_503/);
  down(); await run(120);
  assert.equal(texts.length, 1);
  await run(5);
  down(); await run(5);
  down(); await run(5);
  assert.equal(texts.length, 2);
  await h.pool.query('UPDATE tenant_ondc_config SET cottkart_base_url = NULL');
  await fake.close();
});

test('N.O. log push: above 5% failures of at least 20 pushes', { skip }, async () => {
  process.env.ONDC_ANALYTICS_TOKEN = 'x';
  const real = axios.post;
  const push = async (n, status) => {
    axios.post = async () => ({ status, data: {} });
    for (let i = 0; i < n; i++) await pushTxnLog('select', { context: {} }, 1);
  };
  await push(19, 400); await runAlertChecks();
  assert.equal(texts.length, 0);
  await push(1, 400); await runAlertChecks();
  assert.equal(texts.length, 1);
  assert.match(texts[0], /20 of 20 pushes failed/);
  await push(19, 200); await push(1, 400); skew += 2 * HOUR; await runAlertChecks(); // exactly 5%
  assert.equal(texts.length, 1);
  await push(18, 200); await push(2, 400); await runAlertChecks();
  assert.equal(texts.length, 2);
  axios.post = real;
  delete process.env.ONDC_ANALYTICS_TOKEN;
});

test('one check that fails does not stop the others', { skip }, async () => {
  await outbox('dead');
  await h.pool.query('RENAME TABLE cottkart_events TO hidden_events');
  await runAlertChecks();
  await h.pool.query('RENAME TABLE hidden_events TO cottkart_events');
  assert.equal(texts.length, 1);
  assert.ok(logged.some(l => /cottkart_events_dead could not be checked/.test(l)));
});
