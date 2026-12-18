const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, calls } = require('./helpers/liveOrder');
const { enqueue, registerOutbox, runOutbox, MAX_TRIES } = require('../src/services/cottkart/outbox');
const logger = require('../src/utils/logger');

let fake, done, dead;
registerOutbox('settlement', { call: 'B9', onDone: (row, answer) => { done.push([row.ondc_ref, answer.matched]); }, onDead: (row, e) => { dead.push([row.ondc_ref, e.message]); } });
before(async () => { if (!skip) fake = await startLive(); });
beforeEach(async () => { done = []; dead = []; if (!skip) await clean(fake); });
after(async () => { await fake?.close(); await h.pool.end(); });

const add = (ref = 'recon-1') => enqueue({ tenantId: 1, kind: 'settlement', ref, dedupeKey: ref, body: { recon_id: ref, bap_amount: 5 } });
const job = async () => (await h.pool.query('SELECT *, TIMESTAMPDIFF(SECOND, NOW(), next_attempt_at) AS wait FROM cottkart_outbox'))[0][0];
const makeDue = () => h.pool.query('UPDATE cottkart_outbox SET next_attempt_at = NOW() - INTERVAL 1 SECOND');

test('a job is sent once, however often it is queued or run', { skip }, async () => {
  await add(); await add();
  await runOutbox(); await runOutbox();
  await add();
  await runOutbox();
  assert.deepEqual(calls(fake, 'B9').map(c => c.body), [{ recon_id: 'recon-1', bap_amount: 5 }]);
  assert.deepEqual(done, [['recon-1', true]]);
  assert.equal((await job()).status, 'done');
});

test('two workers at once: every job is sent once', { skip }, async () => {
  for (let i = 0; i < 5; i++) await add(`r${i}`);
  await Promise.all([runOutbox(), runOutbox(), runOutbox()]);
  assert.equal(calls(fake, 'B9').length, 5);
  assert.equal(done.length, 5);
});

test('one that hangs holds up its own order only; jobs of one order and its complaint go one after the other', { skip }, async () => {
  const seen = [];
  let letGo;
  const hang = new Promise(r => { letGo = r; });
  registerOutbox('complaint', { call: async job => { seen.push(job.ondc_ref); if (job.ondc_ref === 'issue-1') await hang; } });
  registerOutbox('cancel', { call: async job => { seen.push(job.ondc_ref); } });
  await h.pool.query("INSERT INTO issue_grievances (tenant_id, issue_id, order_id, status) VALUES (1, 'issue-1', 'order-1', 'open')");
  for (const [kind, ref] of [['complaint', 'issue-1'], ['cancel', 'order-1'], ['cancel', 'order-2'], ['cancel', 'order-3']]) await enqueue({ tenantId: 1, kind, ref, dedupeKey: ref });
  const run = runOutbox();
  await h.settle();
  assert.deepEqual(seen.sort(), ['issue-1', 'order-2', 'order-3']);
  letGo();
  await run;
  assert.equal(seen.at(-1), 'order-1');
  assert.equal(seen.length, 4);
  await h.pool.query('DELETE FROM issue_grievances');
});

test('a job queued in a transaction that is rolled back does not exist', { skip }, async () => {
  const conn = await h.pool.getConnection();
  await conn.beginTransaction();
  await enqueue({ tenantId: 1, kind: 'settlement', ref: 'x', dedupeKey: 'x' }, conn);
  await conn.rollback();
  conn.release();
  assert.equal(await job(), undefined);
  await assert.rejects(enqueue({ tenantId: 1, kind: 'nobody', ref: 'x', dedupeKey: 'x' }), /nobody registered/);
});

test('failures wait longer each time; after the last try the job is dead and logged as an error', { skip }, async t => {
  const errors = t.mock.method(logger, 'error', () => {});
  await add();
  const waits = [];
  for (let i = 1; i <= MAX_TRIES; i++) {
    fake.next('B9', { status: 503 });
    await runOutbox();
    const row = await job();
    assert.equal(row.attempts, i);
    if (i < MAX_TRIES) { assert.equal(row.status, 'pending'); waits.push(row.wait); }
    await runOutbox(); // not due yet
    assert.equal(calls(fake, 'B9').length, i);
    await makeDue();
  }
  for (let i = 1; i < waits.length; i++) assert.ok(waits[i] > waits[i - 1], String(waits));
  const row = await job();
  assert.equal(row.status, 'dead');
  assert.match(row.last_error, /503/);
  assert.equal(dead.length, 1);
  assert.ok(errors.mock.calls.some(c => /recon-1.*given up/.test(c.arguments[0])));
  await runOutbox();
  assert.equal(calls(fake, 'B9').length, MAX_TRIES);
});

test('CottKart says no (4xx): dead at once; 429 is tried again', { skip }, async () => {
  await add();
  fake.next('B9', { status: 429 });
  await runOutbox();
  assert.equal((await job()).status, 'pending');
  fake.next('B9', { status: 422, body: { error: { code: 'BAD_AMOUNT', message: 'no' } } });
  await makeDue();
  await runOutbox();
  assert.equal((await job()).status, 'dead');
  assert.equal(dead.length, 1);
});

test('a job whose worker crashed is picked up again after 5 minutes, not before', { skip }, async () => {
  await add();
  await h.pool.query("UPDATE cottkart_outbox SET status = 'processing', attempts = 1, updated_at = NOW() - INTERVAL 1 MINUTE");
  await runOutbox();
  assert.equal(done.length, 0);
  await h.pool.query('UPDATE cottkart_outbox SET updated_at = NOW() - INTERVAL 6 MINUTE');
  await runOutbox();
  assert.equal(done.length, 1);
  assert.deepEqual([(await job()).status, (await job()).attempts], ['done', 2]);
});

test('crashed during the last try: dead, not tried forever', { skip }, async () => {
  await add();
  await h.pool.query("UPDATE cottkart_outbox SET status = 'processing', attempts = ?, updated_at = NOW() - INTERVAL 6 MINUTE", [MAX_TRIES]);
  await runOutbox();
  assert.equal((await job()).status, 'dead');
  assert.equal(calls(fake, 'B9').length, 0);
  assert.equal(dead.length, 1);
});

test('a key that CottKart does not accept is tried again: no reason to give up on orders', { skip }, async () => {
  await add();
  fake.next('B9', { status: 401 });
  await runOutbox();
  assert.deepEqual([(await job()).status, dead.length], ['pending', 0]);
  await makeDue(); await runOutbox();
  assert.equal((await job()).status, 'done');
});
