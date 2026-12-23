const { skip } = require('./helpers/testDb');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const h = require('./helpers/ondcApp');
const { runMigrations } = require('../src/config/migrations');

const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const OLD_KEY = 'ck_live_0123456789';
let server, base, key;
let ip = 0;
// Every request from another address, so only the limit per key can stop it
const info = apiKey => {
  ip++;
  return fetch(`${base}/api/v1/tenant/info`, { headers: { 'X-API-Key': apiKey, 'X-Forwarded-For': `198.51.${ip >> 8}.${ip & 255}` } });
};
const row = async apiKey => (await h.pool.query('SELECT * FROM api_keys WHERE key_hash = ?', [sha(apiKey)]))[0][0];

before(async () => {
  if (skip) return;
  await h.seed();
  process.env.ADMIN_TOKEN = 'admin';
  server = require('../server').listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await h.pool.end(); });

test('a new key is shown once and stored only as hash and prefix', { skip }, async () => {
  const res = await fetch(`${base}/api/v1/tenant/register`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': 'admin' },
    body: JSON.stringify({ name: 'New Shop', slug: 'new-shop' }) });
  assert.equal(res.status, 201);
  key = (await res.json()).data.api_key;
  assert.match(key, /^ck_live_[0-9a-f]{48}$/);
  const stored = await row(key);
  assert.deepEqual([stored.key_value, stored.key_prefix], [null, key.slice(0, 12)]);
  assert.ok(!JSON.stringify(stored).includes(key));
});

test('dashboard login: GET /tenant/info knows the key but never repeats it', { skip }, async () => {
  await h.pool.query("UPDATE tenants SET api_key = 'their-own-secret' WHERE slug = 'new-shop'");
  const res = await info(key);
  assert.equal(res.status, 200);
  const text = await res.text();
  const { data } = JSON.parse(text);
  assert.deepEqual([data.slug, data.api_key_prefix], ['new-shop', key.slice(0, 12)]);
  assert.ok(!text.includes(key) && !text.includes(sha(key)) && !text.includes('their-own-secret'));
  await h.settle();
  assert.ok((await row(key)).last_used_at);
});

test('wrong, switched off and expired keys are refused; the hash is not a key', { skip }, async () => {
  assert.equal((await info('ck_live_wrong')).status, 401);
  assert.equal((await info(sha(key))).status, 401);
  const set = (column, value) => h.pool.query(`UPDATE api_keys SET ${column} = ${value} WHERE key_hash = ?`, [sha(key)]);
  await set('expires_at', 'NOW() - INTERVAL 1 MINUTE');
  assert.equal((await info(key)).status, 401);
  await set('expires_at', 'NOW() + INTERVAL 1 DAY');
  assert.equal((await info(key)).status, 200);
  await set('is_active', '0');
  assert.equal((await info(key)).status, 401);
  await set('is_active', '1');
});

test('a key stored as plain text after migration 007 works after 012, also when the plain text is cleared', { skip }, async () => {
  await h.pool.query("INSERT INTO api_keys (tenant_id, name, key_value) VALUES (1, 'old', ?)", [OLD_KEY]);
  await h.pool.query("DELETE FROM schema_migrations WHERE name LIKE '012%'");
  await runMigrations();
  assert.equal((await row(OLD_KEY)).key_prefix, 'ck_live_0123');
  await h.pool.query('UPDATE api_keys SET key_value = NULL WHERE key_hash IS NOT NULL'); // database/manual/clear_plain_api_keys.sql
  assert.equal((await info(OLD_KEY)).status, 200);
});

test('rate limit per key, wherever the calls come from', { skip }, async () => {
  let status = 200, n = 0;
  while (status === 200 && n < 301) { status = (await info(key)).status; n++; }
  assert.equal(status, 429);
  assert.equal((await info(OLD_KEY)).status, 200);
});
