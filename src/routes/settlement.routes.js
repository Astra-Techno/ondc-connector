const express = require('express');
const router  = express.Router();
const { resolveTenant } = require('../middleware/tenant');
const {
  getSettlements,
  getSettlementById,
  processSettlement,
  getSettlementStats,
  generateSettlementReport,
  triggerDailySettlements,
  seedDemoSettlements,
  cleanDemoSettlements,
} = require('../controllers/settlement.controller');

router.use(resolveTenant);
router.get('/',                getSettlements);
router.get('/stats',           getSettlementStats);
router.get('/report',          generateSettlementReport);
router.post('/generate-daily', triggerDailySettlements);
router.post('/demo/seed',      seedDemoSettlements);
router.delete('/demo/clean',   cleanDemoSettlements);
router.get('/:id',             getSettlementById);
router.post('/:id/process',    processSettlement);

module.exports = router;
