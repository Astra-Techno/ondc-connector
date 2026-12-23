const { pool } = require('../config/database');
const { success, error } = require('../utils/response');
const { cottkartClient } = require('../services/cottkart/client');
const { checkCottkart } = require('../services/cottkart/reachability');
const inbox = require('../services/cottkart/inbox');
const outbox = require('../services/cottkart/outbox');
const { runVendorSync } = require('../jobs/vendorSync.job');
const { runCatalogSync } = require('../jobs/catalogSync.job');
const logger = require('../utils/logger');

// The link with CottKart, for the dashboard. Payloads stay out: they hold buyer data.

const SHOWN = 100;
const countBy = rows => Object.fromEntries(rows.map(r => [r.status, r.n]));

// GET /dashboard/cottkart
const getLink = async (req, res) => {
  try {
    const id = req.tenant.id;
    const link = (await checkCottkart()).find(s => s.tenantId === id);

    const open = "tenant_id = ? AND status IN ('received', 'processing', 'failed', 'dead')";
    const [eventCounts] = await pool.query(`SELECT status, COUNT(*) AS n FROM cottkart_events WHERE ${open} GROUP BY status`, [id]);
    const [events] = await pool.query(
      `SELECT id, event, entity_type, entity_id, status, attempts, next_attempt_at, last_error, created_at
       FROM cottkart_events WHERE ${open} ORDER BY status = 'dead' DESC, id DESC LIMIT ?`, [id, SHOWN]);

    const unsent = "tenant_id = ? AND status IN ('pending', 'processing', 'dead')";
    const [jobCounts] = await pool.query(`SELECT status, COUNT(*) AS n FROM cottkart_outbox WHERE ${unsent} GROUP BY status`, [id]);
    const [jobs] = await pool.query(
      `SELECT id, kind, ondc_ref, status, attempts, next_attempt_at, last_error, created_at
       FROM cottkart_outbox WHERE ${unsent} ORDER BY status = 'dead' DESC, id DESC LIMIT ?`, [id, SHOWN]);

    const [syncs] = await pool.query(
      `SELECT s.id, s.sync_type, s.status, s.records_synced, s.records_failed, s.error_message, s.started_at, s.completed_at, last.last_success_at
       FROM sync_logs s JOIN (
         SELECT MAX(id) AS id, MAX(IF(status = 'success', completed_at, NULL)) AS last_success_at FROM sync_logs
         WHERE tenant_id = ? AND sync_type IN ('vendor', 'catalog', 'inventory') GROUP BY sync_type
       ) last ON last.id = s.id ORDER BY s.sync_type`, [id]);

    return success(res, {
      status: !link ? 'not_configured' : link.code ? 'unreachable' : 'ok',
      code: link?.code || null,
      inbox: { counts: countBy(eventCounts), events },
      outbox: { counts: countBy(jobCounts), jobs: jobs.map(j => ({ ...j, final: outbox.finalReason(j.kind) })) },
      syncs,
    });
  } catch (err) {
    return error(res, err.message);
  }
};

// POST /dashboard/cottkart/sync — the changes since the last run, vendors first. The jobs take a lock, so a second click is skipped.
const startSync = async (req, res) => {
  try {
    const only = { tenantId: req.tenant.id };
    await cottkartClient(req.tenant.id);
    runVendorSync(only).then(() => runCatalogSync(only)); // these never throw; the result is in sync_logs
    return success(res, null, 'Sync started', 202);
  } catch (err) {
    if (err.code === 'NOT_CONFIGURED') return error(res, 'CottKart is not connected for this account', 409);
    return error(res, err.message);
  }
};

const retry = (what, requeue) => async (req, res) => {
  try {
    if (!await requeue(req.tenant.id, req.params.id)) return error(res, 'Only something that was given up can be retried', 409);
    logger.info(`CottKart ${what} ${req.params.id} queued again (tenant ${req.tenant.id})`);
    return success(res, null, 'Queued again');
  } catch (err) {
    return error(res, err.message);
  }
};
// POST /dashboard/cottkart/events/:id/retry and /dashboard/cottkart/outbox/:id/retry
const retryEvent = retry('event', inbox.retryEvent);
const retryJob = retry('outbox job', outbox.retryJob);

module.exports = { getLink, startSync, retryEvent, retryJob };
