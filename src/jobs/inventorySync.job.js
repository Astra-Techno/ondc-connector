const cron = require('node-cron');
const { toItemId } = require('../services/cottkart/itemId');
const { applyStock } = require('../services/cottkart/catalogStore');
const { runSync, pullAll } = require('./syncRun');
const logger = require('../utils/logger');

// Safety net: stock.changed webhooks are the main way
const runInventorySync = options => runSync('inventory', options, run =>
  pullAll(run, 'A6', {}, s => toItemId(s.product_id, s.variant_id), s => applyStock(run.tenantId, s)));

const startInventorySync = () => {
  cron.schedule('*/15 * * * *', () => runInventorySync());
  logger.info('[InventorySync] Scheduler started (every 15 min)');
};

module.exports = { startInventorySync, runInventorySync };
