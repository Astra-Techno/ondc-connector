const cron = require('node-cron');
const { pool } = require('../config/database');
const { upsertVendor, suspendVendor } = require('../services/cottkart/catalogStore');
const { runSync, pullAll, missingFrom } = require('./syncRun');
const logger = require('../utils/logger');

const syncVendors = async run => {
  // No filter between full runs: otherwise a vendor that opts out would just be missing from the answer
  const pull = await pullAll(run, 'A1', { ondc_opt_in: run.full ? 1 : undefined }, v => String(v.id), v => upsertVendor(run.tenantId, v));
  if (run.full) {
    for (const id of await missingFrom(run, pull, "SELECT external_vendor_id AS id FROM vendors WHERE status <> 'suspended'")) await suspendVendor(run.tenantId, id);
    const [expiring] = await pool.query(`SELECT external_vendor_id AS id FROM vendors WHERE tenant_id = ? AND status = 'active'
      AND fssai_valid_to BETWEEN CURDATE() AND CURDATE() + INTERVAL 30 DAY`, [run.tenantId]);
    if (expiring.length) {
      run.meta.fssai_expiring = expiring.map(v => v.id);
      logger.warn(`[vendorSync] tenant ${run.tenantId}: FSSAI licence ends within 30 days for vendors ${run.meta.fssai_expiring.join(', ')}`);
    }
  }
  const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM vendors WHERE tenant_id = ? AND validation_status = 'excluded'", [run.tenantId]);
  run.meta.excluded = n;
};

const runVendorSync = options => runSync('vendor', options, syncVendors);

const startVendorSync = () => {
  cron.schedule('*/30 * * * *', () => runVendorSync());
  logger.info('[VendorSync] Scheduler started (every 30 min; the nightly full run is started by CatalogSync)');
};

module.exports = { startVendorSync, runVendorSync };
