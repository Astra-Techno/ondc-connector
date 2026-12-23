const cron = require('node-cron');
const { runOutbox } = require('../services/cottkart/outbox');
const { resumeConfirms } = require('../services/ondc/liveOrder');
const logger = require('../utils/logger');

const runOutboxWorker = async () => {
  for (const [name, work] of Object.entries({ runOutbox, resumeConfirms })) {
    await work().catch(e => logger.error(`[Outbox] ${name} failed: ${e.message}`));
  }
};

const startOutboxWorker = () => {
  cron.schedule('*/30 * * * * *', runOutboxWorker);
  logger.info('[Outbox] Worker started (every 30 s)');
};

module.exports = { startOutboxWorker, runOutboxWorker };
