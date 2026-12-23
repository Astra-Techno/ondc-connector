const cron = require('node-cron');
const logger = require('../utils/logger');
const { runIncrementalPush } = require('../services/ondc/incrementalPush');

const startIncrementalPush = () => {
  cron.schedule('* * * * *', () => runIncrementalPush({ everyChange: new Date().getMinutes() % 5 === 0 })
    .catch(e => logger.error(`[IncrementalPush] Failed: ${e.message}`)));
  logger.info('[IncrementalPush] Scheduler started (out of stock: 1 min, other changes: 5 min)');
};

module.exports = { startIncrementalPush };
