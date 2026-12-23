const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startFakeCottkart } = require('./fixtures/fakeCottkart');
const { cottkartClient, toOndcError } = require('../src/services/cottkart/client');
const { toItemId, fromItemId } = require('../src/services/cottkart/itemId');

let fake, client;
before(async () => { if (!skip) { await h.seed(); } });
beforeEach(async () => {
  if (skip) return;
  fake = await startFakeCottkart();
  await h.linkCottkart(fake);
  client = await cottkartClient(1);
});
after(() => h.pool.end());
const code = async p => { try { await p; return null; } catch (e) { return e.code; } };

test('signed calls are accepted, with query, params and body', { skip }, async () => {
  assert.equal((await client.call('A3', { query: { page: 1, vendor_id: undefined } })).data.length, 1);
  assert.equal((await client.call('A2', { params: { id: 1 } })).store_name, 'Test Store');
  assert.equal((await client.call('B1', { body: { items: [{ product_id: 10, qty: 1 }] } })).total, 290);
  await fake.close();
});

test('reads retry on 5xx, never on 4xx; buying calls get one attempt', { skip }, async () => {
  fake.next('A1', { status: 500 });
  assert.equal((await client.call('A1')).data.length, 1);
  assert.equal(await code(client.call('A2', { params: { id: 99 } })), 'NOT_FOUND');
  assert.equal(fake.calls.filter(c => c.name === 'A2').length, 1);
  fake.next('B1', { status: 503 });
  assert.equal(await code(client.call('B1', { body: { items: [] } })), 'HTTP_503');
  assert.equal(fake.calls.filter(c => c.name === 'B1').length, 1);
  await fake.close();
});

test('a timeout, a dead server and missing settings are told apart', { skip }, async () => {
  fake.next('B1', { hang: true });
  assert.equal(await code(client.call('B1', { body: { items: [] } })), 'TIMEOUT');
  await fake.close();
  assert.equal(await code(client.call('B1', { body: { items: [] } })), 'UNREACHABLE');
  assert.equal(await code(cottkartClient(999)), 'NOT_CONFIGURED');
  assert.equal(toOndcError({ code: 'TIMEOUT' }).code, '31001');
  assert.equal(toOndcError({ code: 'OUT_OF_STOCK' }).code, '40002');
});

test('settings are encrypted in the database', { skip }, async () => {
  const [[row]] = await h.pool.query('SELECT * FROM tenant_ondc_config WHERE tenant_id = 1');
  assert.ok(!JSON.stringify([row.cottkart_api_key_enc, row.settlement_bank_json_enc]).includes('TEST0000001'));
  await fake.close();
});

test('item ids translate both ways', () => {
  assert.equal(toItemId(10), 'P10');
  assert.equal(toItemId(10, 3), 'P10-V3');
  assert.deepEqual(fromItemId('P10-V3'), { product_id: '10', variant_id: '3' });
  assert.deepEqual(fromItemId('P10'), { product_id: '10', variant_id: null });
  assert.equal(fromItemId('I9'), null);
});
