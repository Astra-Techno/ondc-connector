const cron = require('node-cron');
const { setTimeout: wait } = require('timers/promises');
const { pool } = require('../config/database');
const { withLock } = require('../utils/withLock');
const logger = require('../utils/logger');

const KEEP_DAYS = 90;

// Small batches with a pause, so order traffic is never held up by one long delete
const runTxnLogRetention = (batch = 1000) => withLock('txn_log_retention', async () => {
  let deleted = 0, affected;
  do {
    [{ affectedRows: affected }] = await pool.query(
      'DELETE FROM ondc_transactions WHERE created_at < NOW() - INTERVAL ? DAY ORDER BY id LIMIT ?', [KEEP_DAYS, batch]);
    deleted += affected;
    if (affected === batch) await wait(100);
  } while (affected === batch);
  logger.info(`[TxnLogRetention] ${deleted} rows older than ${KEEP_DAYS} days deleted`);
});

const startTxnLogRetention = () => {
  cron.schedule('0 3 * * *', () => runTxnLogRetention().catch(e => logger.error(`[TxnLogRetention] failed: ${e.message}`)));
  logger.info('[TxnLogRetention] Scheduler started (daily 03:00)');
};

module.exports = { startTxnLogRetention, runTxnLogRetention };
