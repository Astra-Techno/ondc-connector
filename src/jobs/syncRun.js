// What the vendor, catalog and inventory jobs share: one run per tenant under a lock, one sync_logs row, paging.
const { pool } = require('../config/database');
const { cottkartClient } = require('../services/cottkart/client');
const logger = require('../utils/logger');

const PER_PAGE = 200;

// Reads every page and saves each row. A row that fails is counted and the others go on; a page that fails ends the run.
const pullAll = async (run, call, query, idOf, save) => {
  const ids = new Set();
  let total = null;
  for (let page = 1; total === null || ids.size < total; page++) {
    const answer = await run.client.call(call, { query: { ...query, updated_since: run.since, page, per_page: PER_PAGE } });
    if (!Array.isArray(answer?.data)) throw new Error(`${call} page ${page} has no data list`);
    total = answer.total ?? null;
    if (!answer.data.length) break;
    run.pages++;
    const before = ids.size;
    for (const row of answer.data) {
      const id = idOf(row);
      ids.add(id);
      try {
        if (await save(row)) run.synced++;
        else run.skipped++;
      } catch (e) {
        run.failed++;
        logger.error(`[${run.type}Sync] tenant ${run.tenantId} ${id} failed: ${e.message}`);
      }
    }
    if (ids.size === before) throw new Error(`${call} page ${page} repeats earlier rows`);
  }
  if (total !== null && ids.size < total) throw new Error(`${call} is incomplete: ${ids.size} of ${total}`);
  return { ids, total };
};

// External ids a full pull left out. Only rows CottKart sent before: test shops have no external_updated_at.
// A row changed while we were pulling may be missing from the pages, so it is left alone.
const missingFrom = async (run, { ids, total }, sql) => {
  const [rows] = await pool.query(`${sql} AND tenant_id = ? AND external_updated_at < ?`, [run.tenantId, run.startedAt]);
  const missing = rows.map(r => r.id).filter(id => !ids.has(id));
  if (missing.length && (!ids.size || total === null)) throw new Error(`full pull ${ids.size ? 'has no total' : 'is empty'}, nothing deactivated`);
  if (missing.length > 10 && missing.length > rows.length * 0.3 && process.env.ALLOW_MASS_REMOVAL !== 'true') {
    throw new Error(`full pull leaves out ${missing.length} of ${rows.length}, nothing deactivated; set ALLOW_MASS_REMOVAL=true for one run if that is right`);
  }
  run.meta.deactivated = missing.length;
  return missing;
};

const runTenant = async (type, tenantId, full, work) => {
  const client = await cottkartClient(tenantId);
  const conn = await pool.getConnection();
  const lock = `${type}_sync_${tenantId}`;
  try {
    // Lock names are shared by the whole server, so the database is in it. The nightly run waits for a running one; others skip.
    const [[{ ok }]] = await conn.query("SELECT GET_LOCK(CONCAT(DATABASE(), '.', ?), ?) AS ok", [lock, full ? 600 : 0]);
    if (!ok) {
      logger.warn(`[${type}Sync] tenant ${tenantId}: another run is busy, skipped`);
      return;
    }
    // We hold the lock, so a run that is still pending has died
    await pool.query("UPDATE sync_logs SET status = 'failed', error_message = 'interrupted', completed_at = NOW() WHERE tenant_id = ? AND sync_type = ? AND status = 'pending'", [tenantId, type]);
    const startedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
    // metadata.mode marks the runs of this job. The job before it also logged "success", for runs that saved nothing.
    const [[last]] = await pool.query(`SELECT started_at FROM sync_logs WHERE tenant_id = ? AND sync_type = ? AND status = 'success'
      AND metadata->>'$.mode' IS NOT NULL ORDER BY started_at DESC LIMIT 1`, [tenantId, type]);
    const run = { type, tenantId, client, startedAt, full: full || !last, pages: 0, synced: 0, skipped: 0, failed: 0, meta: {} };
    run.since = run.full ? undefined : Math.floor(last.started_at.getTime() / 1000);
    const metadata = () => JSON.stringify({ mode: run.full ? 'full' : 'incremental', since: run.since, pages: run.pages, skipped: run.skipped, ...run.meta });
    const [{ insertId }] = await pool.query("INSERT INTO sync_logs (tenant_id, sync_type, status, started_at, metadata) VALUES (?, ?, 'pending', ?, ?)",
      [tenantId, type, startedAt, metadata()]);
    let error = null;
    try {
      await work(run);
      if (run.failed) error = `${run.failed} records failed`;
    } catch (e) {
      error = e.message;
    }
    // After a failed run the next one starts from the same updated_since, so nothing is missed
    await pool.query('UPDATE sync_logs SET status = ?, records_synced = ?, records_failed = ?, error_message = ?, completed_at = NOW(), metadata = ? WHERE id = ?',
      [error ? 'failed' : 'success', run.synced, run.failed, error, metadata(), insertId]);
    if (error) logger.error(`[${type}Sync] tenant ${tenantId} failed: ${error}`);
    else logger.info(`[${type}Sync] tenant ${tenantId}: ${run.synced} saved, ${run.skipped} skipped`);
  } finally {
    await conn.query("SELECT RELEASE_LOCK(CONCAT(DATABASE(), '.', ?))", [lock]).catch(() => {});
    conn.release();
  }
};

// type: the sync_logs.sync_type. tenantId: only this tenant (the dashboard's button). Never throws: the jobs run from cron.
const runSync = async (type, { full = false, tenantId = null } = {}, work) => {
  try {
    const [tenants] = await pool.query("SELECT id FROM tenants WHERE status = 'active' AND (? IS NULL OR id = ?) ORDER BY id", [tenantId, tenantId]);
    for (const { id } of tenants) {
      await runTenant(type, id, full, work).catch(e => {
        if (e.code !== 'NOT_CONFIGURED') logger.error(`[${type}Sync] tenant ${id} failed: ${e.message}`);
      });
    }
  } catch (e) {
    logger.error(`[${type}Sync] failed: ${e.message}`);
  }
};

module.exports = { runSync, pullAll, missingFrom };
