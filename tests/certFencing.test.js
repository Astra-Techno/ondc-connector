// A caller who only says it is the Workbench must not reach real orders, and no sender may pick our answer address freely.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
process.env.NODE_ENV = 'test';
process.env.ONDC_SIGNATURE_MODE = 'off';
const { skip } = require('./helpers/testDb');
const h = require('./helpers/ondcApp');
const { startLive, clean, confirmLive, orderRow, calls } = require('./helpers/liveOrder');

let fake, server, base;
before(async () => {
  if (skip) return;
  fake = await startLive();
  h.startApp();
  server = require('../server').listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { if (skip) return; server.close(); await fake.close?.(); await h.pool.end(); });
beforeEach(() => skip || clean(fake));

const post = async (action, message, ctx = {}) => {
  const res = await fetch(`${base}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ context: h.context({ action, ...ctx }), message }) });
  const body = await res.json();
  await h.settle();
  return { status: res.status, body, code: body.message?.error?.code };
};
const workbench = { bap_id: 'workbench.ondc.tech', bap_uri: 'https://wb.example' };

test('certification requests never reach a live order or complaint', { skip }, async () => {
  await confirmLive(h.startApp());
  await h.settle();
  const before = await orderRow();
  assert.equal(before.confirm_state, 'accepted');
  await h.pool.query(`INSERT INTO issue_grievances (tenant_id, issue_id, order_id, issue_type, status, session, complainant_name, raw_payload)
    VALUES (1, 'live-issue', 'order-1', 'item', 'open', '{}', 'Asha', '{}')`);
  h.reset();
  const b5 = calls(fake, 'B5').length;
  for (const [action, message] of [
    ['cancel', { order_id: 'order-1', cancellation_reason_id: '001' }],
    ['confirm', { order: h.order() }],
    ['status', { order_id: 'order-1' }], ['track', { order_id: 'order-1' }],
    ['update', { update_target: 'item', order: { id: 'order-1' } }],
    ['issue', { issue: { id: 'new', refs: [{ ref_type: 'ORDER', ref_id: 'order-1' }], actions: [] } }],
    ['issue', { issue: { id: 'live-issue', status: 'OPEN', complainant_info: { person: { name: 'EVIL' } } } }],
    ['issue_status', { issue_id: 'live-issue' }],
  ]) assert.equal((await post(action, message, workbench)).code, '30018', action);
  assert.deepEqual(h.sent, []);
  assert.equal(calls(fake, 'B5').length, b5);
  assert.deepEqual(await orderRow(), before);
  assert.equal((await h.pool.query("SELECT complainant_name FROM issue_grievances WHERE issue_id = 'live-issue'"))[0][0].complainant_name, 'Asha');
  await h.pool.query('DELETE FROM issue_grievances');
});

test('a certification order still works over HTTP', { skip }, async () => {
  assert.equal((await post('confirm', { order: h.order({ id: 'wb-1' }) }, workbench)).body.message.ack.status, 'ACK');
  assert.equal((await post('confirm', { order: h.order({ id: 'wb-1' }) }, workbench)).body.message.ack.status, 'ACK');
  assert.equal((await orderRow('wb-1')).is_test, 1);
});

test('bad addresses and ids that are no text are refused before anything is stored', { skip }, async () => {
  const count = async () => (await h.pool.query('SELECT COUNT(*) AS n FROM ondc_transactions'))[0][0].n;
  const before = await count();
  const started = Date.now();
  for (const ctx of [{ bap_uri: `https://x.example${'/'.repeat(100000)}x` }, { bap_uri: 'no url' }, { bap_uri: 'file:///etc/passwd' },
    { bpp_uri: 'x'.repeat(501) }, { bap_id: { a: 1 } }]) assert.equal((await post('select', { order: {} }, ctx)).code, '30000');
  assert.equal((await post('cancel', { order_id: { ondc_order_id: 1 } })).code, '30000');
  assert.ok(Date.now() - started < 5000);
  assert.equal(await count(), before);
  assert.equal((await fetch(`${base}/select`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: `"${'x'.repeat(1.5e6)}"` })).status, 413);
});

test('a live cancel needs a 3-digit reason before CottKart is asked', { skip }, async () => {
  await confirmLive(h.startApp());
  await h.settle();
  const b5 = calls(fake, 'B5').length;
  assert.equal((await post('cancel', { order_id: 'order-1', cancellation_reason_id: 'changed my mind' })).code, '30012');
  assert.equal(calls(fake, 'B5').length, b5);
});

test('nothing is posted to an internal address, not even through a redirect or a name', async () => {
  const axiosPath = require.resolve('axios');
  const saved = require.cache[axiosPath];
  delete require.cache[axiosPath];
  delete require.cache[require.resolve('../src/utils/postOutside')];
  const { postOutside } = require('../src/utils/postOutside');
  const address = require('../src/utils/internalAddress');
  let hits = 0;
  const target = http.createServer((req, res) => { hits++; res.writeHead(307, { location: 'http://127.0.0.1:1/' }); res.end(); }).listen(0, '127.0.0.1');
  await new Promise(r => target.once('listening', r));
  const { port } = target.address();
  try {
    for (const host of ['127.0.0.1', 'localhost', '[::1]', '10.0.0.5']) {
      await assert.rejects(postOutside(`http://${host}:${port}/on_select`, {}), { code: 'INTERNAL_ADDRESS' });
    }
    const { lookup } = address;
    try {
      address.lookup = (host, options, done) => lookup('127.0.0.1', options, done);
      await assert.rejects(postOutside(`http://shop.example:${port}/`, {}), /internal address/);
      assert.equal(hits, 0);
      address.lookup = (host, options, done) => (options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4));
      await assert.rejects(postOutside(`http://shop.example:${port}/`, {}), e => e.response?.status === 307);
      assert.equal(hits, 1);
    } finally { address.lookup = lookup; }
  } finally {
    target.close();
    require.cache[axiosPath] = saved;
    delete require.cache[require.resolve('../src/utils/postOutside')];
  }
});
