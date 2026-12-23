const express = require('express');
const router = express.Router();
const { requireAdmin } = require('../middleware/adminToken');
const { listAppConfig, saveAppConfig } = require('../config/appConfig');
const { success, error } = require('../utils/response');
const { pool } = require('../config/database');
const logger = require('../utils/logger');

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

module.exports = router;
