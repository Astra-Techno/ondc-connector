const { pool } = require('../../config/database');
const { cottkartClient } = require('./client');

const CACHE_MS = 60 * 1000;
const PROBE_MS = 5000; // shorter than the client's own retries: /health waits for this
const downSince = new Map();
let cached = null, running = null;

const probe = async tenantId => {
  let code = null, timer;
  try {
    const client = await cottkartClient(tenantId);
    await Promise.race([
      client.call('A1', { query: { page: 1, per_page: 1 } }),
      new Promise((_, reject) => { timer = setTimeout(() => reject({ code: 'TIMEOUT' }), PROBE_MS); }),
    ]);
  } catch (e) {
    code = e.code || 'ERROR';
  } finally {
    clearTimeout(timer);
  }
  if (!code) downSince.delete(tenantId);
  else if (!downSince.has(tenantId)) downSince.set(tenantId, Date.now());
  return { tenantId, code, downSince: downSince.get(tenantId) ?? null };
};

// One light read call per tenant with CottKart settings, at most once a minute.
// → [{ tenantId, code, downSince }]; code null = answered normally, downSince = ms of the first failure in a row
const checkCottkart = async () => {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.states;
  running ??= (async () => {
    const [tenants] = await pool.query(
      `SELECT DISTINCT t.id FROM tenants t JOIN tenant_ondc_config c ON c.tenant_id = t.id AND c.is_active = 1
       WHERE t.status = 'active' AND c.cottkart_base_url IS NOT NULL
         AND c.cottkart_api_key_enc IS NOT NULL AND c.cottkart_webhook_secret_enc IS NOT NULL`);
    const states = await Promise.all(tenants.map(t => probe(t.id)));
    cached = { at: Date.now(), states };
    return states;
  })().finally(() => { running = null; });
  return running;
};

// After the settings change: check one tenant now, and let /health check again too.
const checkTenantNow = tenantId => { cached = null; return probe(tenantId); };

module.exports = { checkCottkart, checkTenantNow };
