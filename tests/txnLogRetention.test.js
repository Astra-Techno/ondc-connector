const { skip } = require('./helpers/testDb');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { runTxnLogRetention } = require('../src/jobs/txnLogRetention.job');

before(async () => { if (!skip) await h.seed(); });
after(() => h.pool.end());

test('deletes every row older than 90 days, in batches, and nothing else', { skip }, async () => {
  for (const days of [200, 10, 91, 89, 92, 93, 0, 94]) {
    await h.pool.query('INSERT INTO ondc_transactions (tenant_id, action, created_at) VALUES (1, ?, NOW() - INTERVAL ? DAY)', [String(days), days]);
  }
  await runTxnLogRetention(2);
  const [rows] = await h.pool.query('SELECT action FROM ondc_transactions ORDER BY id');
  assert.deepEqual(rows.map(r => r.action), ['10', '89', '0']);
});
