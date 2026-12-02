const express = require('express');
const router  = express.Router();
const { resolveTenant } = require('../middleware/tenant');
const {
  getSettlements,
  getSettlementById,
  processSettlement,
  simulatePayout,
  simulateFailure,
  simulateRetry,
  getSettlementStats,
  generateSettlementReport,
  triggerDailySettlements,
  seedDemoSettlements,
  cleanDemoSettlements,
  getReconciliation,
  updateReconciliation,
  getAuditLog,
} = require('../controllers/settlement.controller');

router.use(resolveTenant);

// List & stats
router.get('/',                getSettlements);
router.get('/stats',           getSettlementStats);
router.get('/report',          generateSettlementReport);

// Reconciliation
router.get('/reconciliation',         getReconciliation);
router.put('/reconciliation/:id',     updateReconciliation);

// Audit trail
router.get('/audit-log',       getAuditLog);

// Daily generation
router.post('/generate-daily', triggerDailySettlements);

// Demo management
router.post('/demo/seed',      seedDemoSettlements);
router.delete('/demo/clean',   cleanDemoSettlements);

// Individual settlement
router.get('/:id',             getSettlementById);
router.post('/:id/process',    processSettlement);
router.post('/:id/simulate-payout',   simulatePayout);
router.post('/:id/simulate-failure',  simulateFailure);
router.post('/:id/simulate-retry',    simulateRetry);

module.exports = router;
