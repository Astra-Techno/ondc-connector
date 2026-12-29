const crypto = require('crypto');
const axios = require('axios');
const { blake2b } = require('blakejs');

// PKCS8 DER prefix for a raw 32-byte ed25519 private key (seed)
// Wraps raw key so Node.js crypto can use it
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

// Create a proper Node.js KeyObject from raw base64 ed25519 seed
const buildPrivateKey = (rawBase64) => {
  const rawKey = Buffer.from(rawBase64, 'base64');
  const seed   = rawKey.slice(0, 32); // ONDC provides 32-byte seed
  const pkcs8  = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  return crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
};

// BLAKE-512 (blake2b with 64-byte output) hash of body — required by ONDC spec
const blake512 = (body) => {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return Buffer.from(blake2b(data, undefined, 64)).toString('base64');
};

// Create ONDC-compliant Authorization header
// Spec: https://docs.ondc.org/api/core/signing
const createAuthHeader = (signingPrivateKey, subscriberId, uniqueKeyId, body) => {
  try {
    const created = Math.floor(Date.now() / 1000);
    const expires = created + 300; // 5 minutes

    const bodyHash     = blake512(body);
    const signingString = `(created): ${created}\n(expires): ${expires}\ndigest: BLAKE-512=${bodyHash}`;

    const privateKey = buildPrivateKey(signingPrivateKey);
    const signature  = crypto.sign(null, Buffer.from(signingString), privateKey).toString('base64');

    return [
      `Signature keyId="${subscriberId}|${uniqueKeyId}|ed25519"`,
      `algorithm="ed25519"`,
      `created="${created}"`,
      `expires="${expires}"`,
      `headers="(created) (expires) digest"`,
      `signature="${signature}"`,
    ].join(',');
  } catch (err) {
    throw new Error(`createAuthHeader failed: ${err.message}`);
  }
};

// ─── Verifying inbound requests ───────────────────────────────────────────────
// Registry keys by "subscriber|ukId". A missing key is remembered only briefly.
const keyCache = new Map();
const KEY_TTL_MS = 6 * 3600 * 1000;
const MISS_TTL_MS = 60 * 1000;

const registryLookupUrl = () => process.env.ONDC_REGISTRY_LOOKUP_URL ||
  (/^prod/i.test(process.env.ONDC_ENV || '') ? 'https://prod.registry.ondc.org/v2.0/lookup' : 'https://preprod.registry.ondc.org/v2.0/lookup');

// Returns the base64 signing key, or null if the registry doesn't know it. Throws if the registry is down.
const fetchSigningKey = async (subscriberId, ukId) => {
  const cacheKey = `${subscriberId}|${ukId}`;
  const hit = keyCache.get(cacheKey);
  if (hit && hit.until > Date.now()) return hit.key;

  // v2.0 lookup refuses subscriber_id alone (416 "insufficient filters"); country is the filter every participant has
  const body = { subscriber_id: subscriberId, country: 'IND' };
  const { data } = await axios.post(registryLookupUrl(), body, {
    timeout: 5000,
    headers: {
      'Content-Type': 'application/json',
      Authorization: createAuthHeader(process.env.ONDC_SIGNING_PRIVATE_KEY, process.env.ONDC_SUBSCRIBER_ID, process.env.ONDC_UNIQUE_KEY_ID, body),
    },
  });
  if (!Array.isArray(data)) throw new Error(`unexpected registry answer: ${JSON.stringify(data).slice(0, 200)}`);
  const entry = data.find(s => (s.ukId || s.unique_key_id) === ukId);
  const key = entry?.signing_public_key || null;

  if (keyCache.size > 5000) keyCache.clear(); // shortcut: full clear, use an LRU if buyer apps ever exceed this
  keyCache.set(cacheKey, { key, until: Date.now() + (key ? KEY_TTL_MS : MISS_TTL_MS) });
  return key;
};

// Checks an ONDC Authorization header against the raw request body.
// Returns { ok, reason, unavailable }. unavailable = we could not check, as opposed to a bad signature.
const verifyAuthHeader = async (authHeader, rawBody, expectedSubscriber) => {
  const bad = reason => ({ ok: false, reason });
  if (!authHeader) return bad('no Authorization header');

  const parts = {};
  for (const part of authHeader.replace(/^Signature\s+/i, '').split(',')) {
    const at = part.indexOf('=');
    if (at > 0) parts[part.slice(0, at).trim()] = part.slice(at + 1).trim().replace(/^"|"$/g, '');
  }
  const { keyId, created, expires, signature } = parts;
  if (!keyId || !signature || !created || !expires) return bad('malformed Authorization header');

  const now = Math.floor(Date.now() / 1000);
  if (!(Number(expires) >= now)) return bad('signature expired');
  if (!(Number(created) <= now + 60)) return bad('signature created in the future');

  const [subscriberId, ukId] = keyId.split('|');
  if (!expectedSubscriber || subscriberId !== expectedSubscriber) {
    return bad(`signed by ${subscriberId}, but the request says ${expectedSubscriber}`);
  }

  let publicKeyBase64;
  try {
    publicKeyBase64 = await fetchSigningKey(subscriberId, ukId);
  } catch (e) {
    return { ok: false, unavailable: true, reason: `registry lookup failed: ${e.message}` };
  }
  if (!publicKeyBase64) return bad(`key ${ukId} of ${subscriberId} is not in the registry`);

  try {
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const publicKey = crypto.createPublicKey({
      key: Buffer.concat([spkiPrefix, Buffer.from(publicKeyBase64, 'base64').subarray(0, 32)]), format: 'der', type: 'spki',
    });
    const signingString = `(created): ${created}\n(expires): ${expires}\ndigest: BLAKE-512=${blake512(rawBody)}`;
    return crypto.verify(null, Buffer.from(signingString), publicKey, Buffer.from(signature, 'base64'))
      ? { ok: true } : bad('signature does not match the body');
  } catch (e) {
    return bad(`cannot verify: ${e.message}`);
  }
};

module.exports = { createAuthHeader, verifyAuthHeader, blake512 };
