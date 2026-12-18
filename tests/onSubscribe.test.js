process.env.NODE_ENV = 'test';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

// ONDC's public keys, as in server.js
const PROD = 'MCowBQYDK2VuAyEAwASk2D4O3p/tuD8f9sNQAQlwOU2w3DAumcOK9qHCFwI=';
const PREPROD = 'MCowBQYDK2VuAyEARa/WcMCzNQp4DWjvTI4DK7vHL6EdaHqN4GjFIu9wxxM=';
const ours = crypto.generateKeyPairSync('x25519').privateKey;
const other = crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

let server, url;
before(async () => {
  process.env.ONDC_ENCRYPTION_PRIVATE_KEY = ours.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  server = require('../server').listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  url = `http://127.0.0.1:${server.address().port}/on_subscribe`;
});
after(async () => { server.close(); await require('../src/config/database').pool.end(); });

// Both sides derive the same secret, so a challenge made with ONDC's public key is what ONDC would send
const ask = async (registryUrl, theirKey, manualKey = '') => {
  Object.assign(process.env, { ONDC_REGISTRY_URL: registryUrl, ONDC_REGISTRY_PUBLIC_KEY: manualKey });
  const publicKey = crypto.createPublicKey({ key: Buffer.from(theirKey, 'base64'), format: 'der', type: 'spki' });
  const cipher = crypto.createCipheriv('aes-256-ecb', crypto.diffieHellman({ privateKey: ours, publicKey }), null).setAutoPadding(false);
  const challenge = Buffer.concat([cipher.update('sixteen letters!'), cipher.final()]).toString('base64');
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ challenge }) });
  return { status: res.status, body: await res.json() };
};
const answered = { status: 200, body: { answer: 'sixteen letters!' } };

test('each registry gets its own key', async () => {
  assert.deepEqual(await ask('https://preprod.registry.ondc.org/ondc', PREPROD), answered);
  assert.deepEqual(await ask('https://prod.registry.ondc.org', PROD), answered);
  assert.deepEqual(await ask('', PREPROD), answered);
});

test('a key set by hand wins', async () => {
  for (const registry of ['staging', 'preprod', 'prod']) assert.deepEqual(await ask(`https://${registry}.registry.ondc.org`, other, other), answered);
});

test('staging without a key set by hand is refused, not answered with a wrong key', async () => {
  assert.equal((await ask('https://staging.registry.ondc.org', PREPROD)).status, 500);
});
