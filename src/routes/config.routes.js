const express = require('express');
const router = express.Router();
const { requireAdmin } = require('../middleware/adminToken');
const { listAppConfig, saveAppConfig } = require('../config/appConfig');
const { success, error } = require('../utils/response');
const { pool } = require('../config/database');
const logger = require('../utils/logger');
const { encrypt, decrypt } = require('../utils/secretBox');
const { checkTenantNow } = require('../services/cottkart/reachability');

// These settings are of the whole app, not of one tenant, so a tenant's API key is not enough
router.use(requireAdmin);

router.get('/', async (req, res) => {
  try {
    return success(res, await listAppConfig());
  } catch (e) {
    return error(res, e.message);
  }
});

router.put('/', async (req, res) => {
  try {
    await saveAppConfig(req.body);
    return success(res, await listAppConfig(), 'Settings saved');
  } catch (e) {
    return error(res, e.message, e.invalid ? 400 : 500);
  }
});

// Which stores reach live buyer apps (tenants.ondc_live)
router.get('/tenants', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT id, name, slug, status, ondc_live FROM tenants ORDER BY id');
    return success(res, rows.map(r => ({ ...r, ondc_live: Boolean(r.ondc_live) })));
  } catch (e) {
    return error(res, e.message);
  }
});

router.put('/tenants/:id', async (req, res) => {
  try {
    if (typeof req.body?.ondc_live !== 'boolean') return error(res, 'ondc_live must be true or false', 400);
    const [result] = await pool.query('UPDATE tenants SET ondc_live = ? WHERE id = ?', [req.body.ondc_live, req.params.id]);
    if (!result.affectedRows) return error(res, 'No such tenant', 404);
    logger.warn(`Tenant ${req.params.id} switched ${req.body.ondc_live ? 'on' : 'off'} for live ONDC`);
    return success(res, { id: Number(req.params.id), ondc_live: req.body.ondc_live }, 'Saved');
  } catch (e) {
    return error(res, e.message);
  }
});

// The CottKart connection of one store. The key and the secret are never sent back: only whether they are set.
const linkOf = async tenantId => {
  const [[row]] = await pool.query(
    `SELECT cottkart_base_url, cottkart_api_key_enc, cottkart_webhook_secret_enc, cottkart_contract
     FROM tenant_ondc_config WHERE tenant_id = ? AND is_active = 1 LIMIT 1`, [tenantId]);
  if (!row) return null;
  let keyEnd = null;
  try { keyEnd = row.cottkart_api_key_enc ? decrypt(row.cottkart_api_key_enc).slice(-4) : null; } catch { /* stored with another APP_ENC_KEY */ }
  return { base_url: row.cottkart_base_url, contract: row.cottkart_contract, api_key_set: !!row.cottkart_api_key_enc,
    api_key_end: keyEnd, secret_set: !!row.cottkart_webhook_secret_enc };
};

// https only; plain http only to this machine (a local CottKart, the test fake)
const readBaseUrl = value => {
  let url;
  try { url = new URL(String(value ?? '').trim()); } catch { return null; }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && local)) || url.username || url.password || url.search || url.hash) return null;
  return url.href.replace(/\/$/, '');
};

router.get('/tenants/:id/cottkart', async (req, res) => {
  try {
    const link = await linkOf(req.params.id);
    return link ? success(res, link) : error(res, 'No active ONDC config for this store', 404);
  } catch (e) {
    return error(res, e.message);
  }
});

// Body { base_url, api_key?, secret? }. An empty key or secret keeps the stored one.
router.put('/tenants/:id/cottkart', async (req, res) => {
  try {
    const body = req.body || {};
    const baseUrl = readBaseUrl(body.base_url);
    if (!baseUrl) return error(res, 'CottKart URL must be an https address, like https://www.cottkart.com/api/ondc/v1', 400);
    const text = v => (typeof v === 'string' ? v.trim() : v == null ? '' : null);
    const apiKey = text(body.api_key), secret = text(body.secret);
    if (apiKey === null || (apiKey && !/^ck_\S+$/.test(apiKey)) || apiKey.length > 255) return error(res, 'API key must start with ck_ and have no spaces', 400);
    if (secret === null || /\s/.test(secret) || secret.length > 255) return error(res, 'Webhook secret must have no spaces', 400);

    const link = await linkOf(req.params.id);
    if (!link) return error(res, 'No active ONDC config for this store', 404);
    if ((!apiKey && !link.api_key_set) || (!secret && !link.secret_set)) return error(res, 'The API key and the webhook secret are needed the first time', 400);

    await pool.query(
      `UPDATE tenant_ondc_config SET cottkart_base_url = ?,
         cottkart_api_key_enc = COALESCE(?, cottkart_api_key_enc), cottkart_webhook_secret_enc = COALESCE(?, cottkart_webhook_secret_enc)
       WHERE tenant_id = ? AND is_active = 1`,
      [baseUrl, apiKey ? encrypt(apiKey) : null, secret ? encrypt(secret) : null, req.params.id]);
    const changed = [baseUrl !== link.base_url && 'URL', apiKey && 'API key', secret && 'webhook secret'].filter(Boolean);
    logger.warn(`Tenant ${req.params.id}: CottKart connection saved (${changed.join(', ') || 'no change'})`);

    const { code } = await checkTenantNow(Number(req.params.id));
    return success(res, { ...(await linkOf(req.params.id)), check: code || 'ok' }, 'Saved');
  } catch (e) {
    return error(res, e.message);
  }
});

module.exports = router;
