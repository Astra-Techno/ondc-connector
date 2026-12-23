const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
process.env.NODE_ENV = 'test';
const app = require('../server');
const { pool } = require('../src/config/database');

let server, base;
before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await pool.end(); });

const CLOSED = [
  ['GET', '/health/analytics'], ['GET', '/debug/logs'], ['GET', '/debug/workbench'],
  ['DELETE', '/debug/workbench'], ['POST', '/api/v1/tenant/register'],
];

test('operator routes are 404 without ADMIN_TOKEN and 401 with a wrong one', async () => {
  for (const [method, url] of CLOSED) {
    delete process.env.ADMIN_TOKEN;
    assert.equal((await fetch(base + url, { method })).status, 404, url);
    process.env.ADMIN_TOKEN = 'secret';
    assert.equal((await fetch(base + url, { method })).status, 401, url);
    assert.equal((await fetch(base + url, { method, headers: { 'x-admin-token': 'wrong' } })).status, 401, url);
  }
  const ok = await fetch(base + '/debug/workbench', { headers: { 'x-admin-token': 'secret' } });
  assert.equal(ok.status, 200);
});

test('the connector has no payout code', () => {
  assert.deepEqual(Object.keys(require('../src/services/settlement.service')).sort(),
    ['generateDailySettlements', 'recordPayout', 'settleOrder', 'writeAudit']); // recordPayout: CottKart tells us it paid
});
