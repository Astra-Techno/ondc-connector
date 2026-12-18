const express = require('express');
const router = express.Router();
const { requireAdmin } = require('../middleware/adminToken');
const { listAppConfig, saveAppConfig } = require('../config/appConfig');
const { success, error } = require('../utils/response');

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

module.exports = router;
