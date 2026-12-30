const express = require('express');
const router = express.Router();
const { getVendors, getVendor, updateVendor, setCityCode } = require('../controllers/vendor.controller');
const { resolveTenant } = require('../middleware/tenant');

router.use(resolveTenant);
router.get('/', getVendors);
router.get('/:vendor_id', getVendor);
router.put('/:vendor_id', updateVendor);
router.put('/:vendor_id/city-code', setCityCode);

module.exports = router;
