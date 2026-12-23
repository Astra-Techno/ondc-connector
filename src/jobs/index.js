const { startCatalogSync }   = require('./catalogSync.job');
const { startVendorSync }    = require('./vendorSync.job');
const { startInventorySync } = require('./inventorySync.job');
const { startInbox }         = require('../services/cottkart/inbox');
const { startIncrementalPush } = require('./incrementalPush.job');
const { startOpenOrderSweep } = require('./openOrderSweep.job');
const { startOutboxWorker }  = require('./outboxWorker.job');
const { startAlerts }        = require('./alerts.job');
const { startTxnLogRetention } = require('./txnLogRetention.job');
const { startTenantWebhooks } = require('../services/tenantWebhooks');
const logger = require('../utils/logger');

let cron;
try { cron = require('node-cron'); } catch (e) { cron = null; }

const startAllJobs = () => {
  logger.info('Starting background scheduler jobs...');

  startVendorSync();     // every 30 min
  startCatalogSync();    // every 30 min; vendors and products in full at 02:00
  startInventorySync();  // every 15 min
  startInbox();          // every 5 s: CottKart webhooks and unsent buyer app callbacks
  startIncrementalPush(); // every 1 min
  startOpenOrderSweep(); // hourly
  startOutboxWorker();   // every 30 s
  startTenantWebhooks(); // every 1 min: retries
  startAlerts();         // every 5 min: dead events, backlog, CottKart down, failed syncs, complaint time limits
  startTxnLogRetention(); // daily 03:00

  // Daily settlements at midnight
  if (cron) {
    cron.schedule('0 0 * * *', async () => {
      try {
        const { generateDailySettlements } = require('../services/settlement.service');
        await generateDailySettlements();
      } catch (e) {
        logger.error('[Settlement] Daily job failed:', e.message);
      }
    });
    logger.info('[Settlement] Daily settlement job scheduled (00:00)');
  }

  logger.info('All scheduler jobs started');
};

module.exports = { startAllJobs };
