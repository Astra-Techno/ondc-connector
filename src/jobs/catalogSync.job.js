const cron = require('node-cron');
const { pool } = require('../config/database');
const { toItemId } = require('../services/cottkart/itemId');
const { upsertProduct, saveCategories } = require('../services/cottkart/catalogStore');
const { runSync, pullAll, missingFrom } = require('./syncRun');
const { runVendorSync } = require('./vendorSync.job');
const logger = require('../utils/logger');

const syncProducts = async run => {
  const { tenantId, client, full } = run;
  if (full) run.meta.categories = await saveCategories(tenantId, (await client.call('A7')).data);
  const pull = await pullAll(run, 'A3', { include_deleted: full ? undefined : 1 }, p => toItemId(p.id), async p => {
    try {
      return await upsertProduct(tenantId, p, client);
    } catch (e) {
      await pool.query("UPDATE products SET ondc_sync_status = 'failed', updated_at = updated_at WHERE tenant_id = ? AND external_product_id = ?", [tenantId, toItemId(p.id)]);
      throw e;
    }
  });
  if (full) {
    const missing = await missingFrom(run, pull, 'SELECT external_product_id AS id FROM products WHERE is_active = 1');
    if (missing.length) {
      await pool.query('UPDATE products SET is_active = 0 WHERE tenant_id = ? AND external_product_id IN (?) AND external_updated_at < ?', [tenantId, missing, run.startedAt]);
    }
  }
  const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM products WHERE tenant_id = ? AND is_active = 1 AND validation_status = 'excluded'", [tenantId]);
  run.meta.excluded = n;
};

const runCatalogSync = options => runSync('catalog', options, syncProducts);

const startCatalogSync = () => {
  // 5 minutes after the vendors
  cron.schedule('5,35 * * * *', () => runCatalogSync());
  cron.schedule('0 2 * * *', async () => {
    await runVendorSync({ full: true });
    await runCatalogSync({ full: true });
  });
  logger.info('[CatalogSync] Scheduler started (every 30 min, full at 02:00)');
};

module.exports = { startCatalogSync, runCatalogSync };
