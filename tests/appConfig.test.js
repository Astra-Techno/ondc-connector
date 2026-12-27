const { skip, resetDb } = require('./helpers/testDb');
const { test, before, after } = require('node:test');
process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const { pool } = require('../src/config/database');
const { runMigrations } = require('../src/config/migrations');
const { loadAppConfig } = require('../src/config/appConfig');
const { encrypt, decrypt } = require('../src/utils/secretBox');

const KEYS = ['APP_ENC_KEY', 'ADMIN_TOKEN', 'GRO_PHONE', 'GRO_EMAIL', 'ALERT_WEBHOOK_URL', 'ONDC_SIGNATURE_MODE'];
const forget = () => { for (const key of KEYS) delete process.env[key]; };
const set = (key, value) => pool.query('UPDATE app_config SET config_value = ? WHERE config_key = ?', [value, key]);
before(async () => { forget(); if (!skip) { await resetDb(pool); await runMigrations(); } });
after(() => pool.end());

test('makes the two secrets once, the same for processes that start together, and keeps them', { skip }, async () => {
  await Promise.all([loadAppConfig(), loadAppConfig()]);
  const { APP_ENC_KEY, ADMIN_TOKEN } = process.env;
  assert.match(APP_ENC_KEY, /^[0-9a-f]{64}$/);
  assert.match(ADMIN_TOKEN, /^[0-9a-f]{64}$/);
  const box = encrypt('x');
  forget();
  await loadAppConfig();
  assert.deepEqual([process.env.APP_ENC_KEY, process.env.ADMIN_TOKEN, decrypt(box)], [APP_ENC_KEY, ADMIN_TOKEN, 'x']);
});

test('a filled-in row wins over .env, an empty one leaves .env alone', { skip }, async () => {
  forget();
  Object.assign(process.env, { GRO_PHONE: 'from env', GRO_EMAIL: 'from env' });
  await set('GRO_PHONE', ' 9000000001 ');
  await loadAppConfig();
  assert.deepEqual([process.env.GRO_PHONE, process.env.GRO_EMAIL, process.env.ONDC_SIGNATURE_MODE], ['9000000001', 'from env', undefined]);
});

test('a secret that stands in .env is not replaced by a new one', { skip }, async () => {
  forget();
  await set('APP_ENC_KEY', '');
  process.env.APP_ENC_KEY = 'ab'.repeat(32);
  await loadAppConfig();
  assert.equal(process.env.APP_ENC_KEY, 'ab'.repeat(32));
});

test('dashboard: only with the admin token; secrets are never sent back; changes are checked and work at once', { skip }, async t => {
  forget();
  const server = require('../server').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(r => server.once('listening', r));
  const call = async (body, token = process.env.ADMIN_TOKEN) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/config`, { method: body ? 'PUT' : 'GET', body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'tenant-key', ...(token ? { 'X-Admin-Token': token } : {}) } });
    const answer = await res.json();
    return { status: res.status, answer, text: JSON.stringify(answer) };
  };
  await loadAppConfig();
  assert.deepEqual([(await call(null, null)).status, (await call({ GRO_PHONE: '' }, 'wrong')).status], [401, 401]);

  const token = 'a-new-admin-token-123', hook = 'https://hooks.example/secret-path';
  const saved = await call({ GRO_PHONE: ' 9000000002 ', GRO_EMAIL: 'gro@shop.example', ALERT_WEBHOOK_URL: hook, ONDC_SIGNATURE_MODE: 'enforce', ADMIN_TOKEN: token });
  assert.equal(saved.status, 200);
  assert.deepEqual([process.env.GRO_PHONE, process.env.ONDC_SIGNATURE_MODE, process.env.ADMIN_TOKEN], ['9000000002', 'enforce', token]);
  const { text, answer } = await call();
  for (const secret of [token, 'secret-path', process.env.APP_ENC_KEY]) assert.ok(!text.includes(secret) && !saved.text.includes(secret));
  assert.deepEqual(answer.data.map(s => [s.key, s.is_set, s.value]), [['GRO_PHONE', true, '9000000002'], ['GRO_EMAIL', true, 'gro@shop.example'],
    ['ALERT_WEBHOOK_URL', true, undefined], ['ONDC_SIGNATURE_MODE', true, 'enforce'], ['ADMIN_TOKEN', true, undefined], ['APP_ENC_KEY', true, undefined]]);

  const rows = async () => (await pool.query('SELECT * FROM app_config ORDER BY config_key'))[0];
  const before = await rows();
  for (const bad of [{}, { GRO_PHONE: 'x' }, { GRO_EMAIL: 'x' }, { ALERT_WEBHOOK_URL: 'http://x.example' }, { ONDC_SIGNATURE_MODE: 'on' }, { ADMIN_TOKEN: '' }, { ADMIN_TOKEN: 'short' },
    { APP_ENC_KEY: 'ab'.repeat(32) }, { NODE_OPTIONS: 'x' }, { constructor: 'x' }, { GRO_PHONE: 5 }, { GRO_PHONE: '9000000003', GRO_EMAIL: 'x' }]) assert.equal((await call(bad)).status, 400, JSON.stringify(bad));
  assert.deepEqual(await rows(), before);

  await call({ ALERT_WEBHOOK_URL: '', ONDC_SIGNATURE_MODE: '' });
  assert.deepEqual([process.env.ALERT_WEBHOOK_URL, process.env.ONDC_SIGNATURE_MODE], [undefined, undefined]);
});

test('the admin switches a store on and off for live ONDC; a tenant key is not enough', { skip }, async t => {
  const server = require('../server').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(r => server.once('listening', r));
  await loadAppConfig();
  await pool.query("INSERT INTO tenants (id, name, slug, status) VALUES (7, 'Shop', 'shop', 'active')");
  const call = async (path, body, token = process.env.ADMIN_TOKEN) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/config/tenants${path}`, { method: body ? 'PUT' : 'GET', body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Admin-Token': token } : {}) } });
    return { status: res.status, answer: await res.json() };
  };
  const live = async () => (await pool.query('SELECT ondc_live FROM tenants WHERE id = 7'))[0][0].ondc_live;

  assert.equal(await live(), 0); // off until switched on
  assert.deepEqual([(await call('', null, null)).status, (await call('/7', { ondc_live: true }, 'wrong')).status], [401, 401]);
  assert.equal(await live(), 0);
  assert.deepEqual((await call('')).answer.data.find(r => r.id === 7), { id: 7, name: 'Shop', slug: 'shop', status: 'active', ondc_live: false });
  for (const bad of [{}, { ondc_live: 1 }, { ondc_live: 'true' }]) assert.equal((await call('/7', bad)).status, 400);
  assert.equal((await call('/999', { ondc_live: true })).status, 404);
  assert.equal((await call('/7', { ondc_live: true })).status, 200);
  assert.equal(await live(), 1);
  await call('/7', { ondc_live: false });
  assert.equal(await live(), 0);
});

test('the admin sets and changes a store\'s CottKart connection; secrets never come back; a bad key is reported', { skip }, async t => {
  const { startFakeCottkart } = require('./fixtures/fakeCottkart');
  const fake = await startFakeCottkart({ apiKey: 'ck_live_good1234', secret: 'whsec_good' });
  const server = require('../server').listen(0, '127.0.0.1');
  t.after(async () => { server.close(); await fake.close(); });
  await new Promise(r => server.once('listening', r));
  await loadAppConfig();
  await pool.query("INSERT INTO tenants (id, name, slug, status) VALUES (8, 'Kart', 'kart', 'active')");
  await pool.query(`INSERT INTO tenant_ondc_config (tenant_id, subscriber_id, subscriber_url, unique_key_id, signing_public_key, signing_private_key,
    encryption_public_key, encryption_private_key, is_active, cottkart_contract) VALUES (8, 'k.example', 'https://k.example', 'k0', '', '', '', '', 1, '2')`);
  const call = async (body, token = process.env.ADMIN_TOKEN, id = 8) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/config/tenants/${id}/cottkart`, { method: body ? 'PUT' : 'GET', body: body && JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Admin-Token': token } : {}) } });
    const answer = await res.json();
    return { status: res.status, data: answer.data, text: JSON.stringify(answer) };
  };
  const stored = async () => (await pool.query('SELECT cottkart_base_url u, cottkart_api_key_enc k, cottkart_webhook_secret_enc s FROM tenant_ondc_config WHERE tenant_id = 8'))[0][0];

  assert.deepEqual([(await call(null, null)).status, (await call({ base_url: fake.baseUrl }, 'wrong')).status, (await call(null, undefined, 999)).status], [401, 401, 404]);
  assert.deepEqual((await call()).data, { base_url: null, contract: '2', api_key_set: false, api_key_end: null, secret_set: false });
  const before = await stored();
  for (const bad of [{}, { base_url: 'http://www.cottkart.com/api' }, { base_url: 'https://u:p@cottkart.com' }, { base_url: 'nope' },
    { base_url: fake.baseUrl, api_key: 'ck_live_x' }, // first time needs the secret too
    { base_url: fake.baseUrl, api_key: 'live_x', secret: 's' }, { base_url: fake.baseUrl, api_key: 'ck_live x', secret: 's' },
    { base_url: fake.baseUrl, api_key: 5, secret: 's' }, { base_url: fake.baseUrl, api_key: 'ck_live_x', secret: 'a b' }]) assert.equal((await call(bad)).status, 400, JSON.stringify(bad));
  assert.deepEqual(await stored(), before);

  const first = await call({ base_url: ` ${fake.baseUrl}/ `, api_key: ' ck_live_good1234 ', secret: 'whsec_good' });
  assert.equal(first.status, 200);
  assert.deepEqual(first.data, { base_url: fake.baseUrl, contract: '2', api_key_set: true, api_key_end: '1234', secret_set: true, check: 'ok' });
  assert.ok(!first.text.includes('ck_live_good') && !first.text.includes('whsec_good'));
  const row = await stored();
  assert.deepEqual([decrypt(row.k), decrypt(row.s)], ['ck_live_good1234', 'whsec_good']);

  // Empty key and secret keep the stored ones; a wrong key is saved but reported
  assert.equal((await call({ base_url: fake.baseUrl, api_key: '', secret: '' })).data.check, 'ok');
  assert.deepEqual(await stored(), row);
  const wrong = await call({ base_url: fake.baseUrl, api_key: 'ck_live_wrong999' });
  assert.deepEqual([wrong.status, wrong.data.check, wrong.data.api_key_end], [200, 'BAD_SIGNATURE', 'g999']);
  assert.equal(decrypt((await stored()).s), 'whsec_good');
});
