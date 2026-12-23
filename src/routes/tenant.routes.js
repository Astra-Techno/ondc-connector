const express = require('express');
const router = express.Router();
const { registerTenant, getTenantInfo, replaceApiKey } = require('../controllers/tenant.controller');
const { resolveTenant } = require('../middleware/tenant');
const { requireAdmin } = require('../middleware/adminToken');

router.post('/register', requireAdmin, registerTenant);
router.get('/info', resolveTenant, getTenantInfo);
router.post('/api-key', resolveTenant, replaceApiKey);

module.exports = router;
