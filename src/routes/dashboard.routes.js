const express = require('express');
const router = express.Router();
const { getStats, getSyncLogs, getTransactions, getIgmFlows, getIgmFlow } = require('../controllers/dashboard.controller');
const { getLink, startSync, retryEvent, retryJob } = require('../controllers/cottkart.controller');
const { resolveTenant } = require('../middleware/tenant');

router.use(resolveTenant);
router.get('/stats',        getStats);
router.get('/sync-logs',    getSyncLogs);
router.get('/transactions', getTransactions);
router.get('/igm-flows',    getIgmFlows);
router.get('/igm-flow/:transaction_id', getIgmFlow);
router.get('/cottkart', getLink);
router.post('/cottkart/sync', startSync);
router.post('/cottkart/events/:id/retry', retryEvent);
router.post('/cottkart/outbox/:id/retry', retryJob);

module.exports = router;
