const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
process.env.NODE_ENV = 'test';

const newKey = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    seed: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64'),
    pub: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'),
  };
};
const ours = newKey(), buyer = newKey();
Object.assign(process.env, { ONDC_SIGNING_PRIVATE_KEY: ours.seed, ONDC_SUBSCRIBER_ID: 'seller.example', ONDC_UNIQUE_KEY_ID: 'k0' });

const axios = require('axios');
const app = require('../server');
const { pool } = require('../src/config/database');
const { createAuthHeader } = require('../src/utils/crypto');

let server, url, lookups, registry;
axios.post = async (_url, body, options) => {
  lookups.push(options.headers);
  if (body.country !== 'IND') throw Object.assign(new Error('Request failed with status code 416'), { response: { status: 416 } }); // as the real registry
  return registry(body);
};
before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  url = `http://127.0.0.1:${server.address().port}/on_support`; // smallest handler: ACK only
});
after(async () => { server.close(); await pool.end(); });

let n = 0;
beforeEach(() => {
  process.env.ONDC_SIGNATURE_MODE = 'enforce';
  lookups = [];
  registry = body => ({ data: [{ subscriber_id: body.subscriber_id, ukId: 'k1', signing_public_key: buyer.pub }] });
});

// on_* requests are checked against bpp_id; a new id each time keeps the key cache out of the way
const request = ({ id = `s${n++}.example`, signer = id, key = buyer.seed, kid = 'k1', tamper = false, header } = {}) => {
  const body = JSON.stringify({ context: { action: 'on_support', bpp_id: id, bap_id: 'seller.example', timestamp: '2026-12-15T10:00:00.000Z' }, message: { price: 1.0, name: 'அரிசி' } }, null, 1);
  const auth = header !== undefined ? header : createAuthHeader(key, signer, kid, body);
  return fetch(url, { method: 'POST', body: tamper ? body.replace('1', '2') : body,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) } })
    .then(async r => ({ status: r.status, body: await r.json() }));
};

test('accepts a valid signature over the raw bytes, and signs the registry lookup', async () => {
  const r = await request();
  assert.equal(r.status, 200);
  assert.equal(r.body.message.ack.status, 'ACK');
  assert.match(lookups[0].Authorization, /keyId="seller\.example\|k0\|ed25519"/);
});

test('asks the registry once per key', async () => {
  await request({ id: 'cached.example' }); await request({ id: 'cached.example' });
  assert.equal(lookups.length, 1);
});

for (const [name, options] of Object.entries({
  'no header': { header: '' },
  'garbage header': { header: 'Signature nonsense' },
  'changed body': { tamper: true },
  'another key': { key: ours.seed },
  'key not in the registry': { kid: 'k9' },
  'signed by a different subscriber': { signer: 'evil.example' },
  'expired': { header: 'Signature keyId="x|k1|ed25519",created="1",expires="2",signature="AA=="' },
})) {
  test(`rejects: ${name}`, async () => {
    const r = await request(options);
    assert.equal(r.status, 401);
    assert.equal(r.body.message.error.code, '30016');
  });
}

test('registry down → 31001, never "allow"', async () => {
  registry = () => { throw new Error('ECONNREFUSED'); };
  const r = await request();
  assert.equal(r.body.message.ack.status, 'NACK');
  assert.equal(r.body.message.error.code, '31001');
});

test('log mode lets everything through', async () => {
  process.env.ONDC_SIGNATURE_MODE = 'log';
  assert.equal((await request({ header: '' })).body.message.ack.status, 'ACK');
});

test('the path, not context.action, decides who must have signed', async () => {
  const send = (path, action, signer) => {
    const body = JSON.stringify({ context: { action, bpp_id: 'evil.example', bap_id: 'victim.example', bap_uri: 'https://victim.example' }, message: {} });
    return fetch(url.replace('/on_support', path), { method: 'POST', body,
      headers: { 'content-type': 'application/json', authorization: createAuthHeader(buyer.seed, signer, 'k1', body) } }).then(r => r.status);
  };
  for (const path of ['/cancel', '/Cancel', '/on_recon', '/ON_RECON/']) assert.equal(await send(path, 'on_cancel', 'evil.example'), 401, path);
  assert.equal(await send('/on_support', 'cancel', 'victim.example'), 401);
  assert.equal(await send('/on_support', 'cancel', 'evil.example'), 200);
});

test('ONDC_GATEWAY_ID: a /search passed on by the gateway needs its signature too', async t => {
  process.env.ONDC_GATEWAY_ID = 'gateway.example';
  t.after(() => { delete process.env.ONDC_GATEWAY_ID; });
  const body = JSON.stringify({ context: { action: 'search', bap_id: 'searcher.example', bap_uri: 'https://searcher.example' } });
  const search = gateway => fetch(url.replace('/on_support', '/search'), { method: 'POST', body, headers: { 'content-type': 'application/json',
    authorization: createAuthHeader(buyer.seed, 'searcher.example', 'k1', body), ...(gateway ? { 'x-gateway-authorization': createAuthHeader(buyer.seed, gateway, 'k1', body) } : {}) } }).then(r => r.status);
  assert.deepEqual([await search(), await search('gateway.example'), await search('evil.example')], [200, 200, 401]);
});
