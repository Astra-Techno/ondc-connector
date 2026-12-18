const express = require('express');
const router = express.Router();
const { getOrders, getOrder, getOrderTimeline, getOrderLogs, getOrderEvents, retryOrderCallback, updateOrderStatus } = require('../controllers/order.controller');
const { resolveTenant } = require('../middleware/tenant');

router.use(resolveTenant);
router.get('/', getOrders);
router.get('/:order_id', getOrder);
router.get('/:order_id/timeline', getOrderTimeline);
router.get('/:order_id/logs', getOrderLogs);
router.get('/:order_id/events', getOrderEvents);
router.post('/:order_id/events/:event_id/retry', retryOrderCallback);
router.put('/:order_id/status', updateOrderStatus);
router.put('/:order_id/workflow', require('../controllers/ondc.controller').setWorkflowProfile);

module.exports = router;
