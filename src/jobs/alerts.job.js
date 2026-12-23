const cron = require('node-cron');
const { pool } = require('../config/database');
const { withLock } = require('../utils/withLock');
const { alert } = require('../services/alerts');
const { checkCottkart } = require('../services/cottkart/reachability');
const { takeLogPushStats } = require('../services/ondc/logPublisher.service');
const logger = require('../utils/logger');

const OUTBOX_LIMIT = 50;
const DOWN_MS = 4.5 * 60 * 1000; // "5 minutes", with room for a run that starts a little early
const LOG_PUSH_SAMPLE = 20;      // fewer pushes say nothing about a rate
const LOG_PUSH_MAX_RATE = 0.05;

// A problem that lasts is reported again the next day
const today = () => new Date().toISOString().slice(0, 10);
const rows = async (sql, id, text) => (await pool.query(sql))[0].map(r => ({ id: id(r), text: text(r) }));

// Each check finds what is wrong now: [{ id, text }], or null when it can't tell yet. An id is reported once.
// The time limits in the queries only matter after a restart, when the reported ids are forgotten.
const CHECKS = [
  ['cottkart_events_dead', 'CottKart webhook(s) given up', () => rows(
    "SELECT id, event, tenant_id FROM cottkart_events WHERE status = 'dead' AND processed_at > NOW() - INTERVAL 1 DAY ORDER BY id",
    r => r.id, r => `#${r.id} ${r.event} (tenant ${r.tenant_id})`)],

  ['cottkart_outbox_dead', 'call(s) to CottKart given up', () => rows(
    "SELECT id, kind, tenant_id, ondc_ref FROM cottkart_outbox WHERE status = 'dead' AND updated_at > NOW() - INTERVAL 1 DAY ORDER BY id",
    r => r.id, r => `#${r.id} ${r.kind} for ${r.ondc_ref} (tenant ${r.tenant_id})`)],

  ['cottkart_outbox_backlog', 'problem: too many calls to CottKart are waiting', async () => {
    const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM cottkart_outbox WHERE status IN ('pending', 'processing')");
    return n > OUTBOX_LIMIT ? [{ id: today(), text: `${n} in cottkart_outbox` }] : [];
  }],

  ['cottkart_unreachable', 'tenant(s) without a working CottKart for 5 minutes', async () =>
    (await checkCottkart()).filter(s => s.downSince && Date.now() - s.downSince >= DOWN_MS)
      .map(s => ({ id: `${s.tenantId} ${today()}`, text: `tenant ${s.tenantId}: ${s.code}` }))],

  // Only the last finished run of each kind: a run that succeeded since then has repaired it
  ['sync_failed', 'sync job(s) failing', () => rows(
    `SELECT s.id, s.tenant_id, s.sync_type FROM sync_logs s
     JOIN (SELECT MAX(id) AS id FROM sync_logs WHERE status IN ('success', 'failed') AND created_at > NOW() - INTERVAL 1 DAY
           GROUP BY tenant_id, sync_type) last ON last.id = s.id
     WHERE s.status = 'failed' ORDER BY s.id`,
    r => `${r.tenant_id} ${r.sync_type} ${today()}`, r => `${r.sync_type} of tenant ${r.tenant_id} (sync_logs #${r.id})`)],

  // igmSlaWatcher. Only tells a person: escalating is the buyer's right. One alert when a limit is near, one when it has passed.
  // 'open' = not answered yet, so the response limit still counts.
  ['igm_sla', 'complaint(s) near or past a time limit', () => rows(
    `SELECT l.*, l.due < NOW() AS past FROM (
       SELECT i.issue_id, i.tenant_id, i.order_id, 'response' AS what, i.expected_response_by AS due FROM issue_grievances i
       WHERE i.status = 'open' AND i.expected_response_by BETWEEN NOW() - INTERVAL 1 DAY AND NOW() + INTERVAL 30 MINUTE
       UNION ALL
       SELECT i.issue_id, i.tenant_id, i.order_id, 'resolution', i.expected_resolution_by FROM issue_grievances i
       WHERE i.status IN ('open', 'in_progress') AND i.expected_resolution_by BETWEEN NOW() - INTERVAL 1 DAY AND NOW() + INTERVAL 2 HOUR
     ) l LEFT JOIN ondc_orders o ON o.ondc_order_id = l.order_id WHERE COALESCE(o.is_test, 0) = 0 ORDER BY l.due`,
    r => `${r.issue_id} ${r.what} ${r.past}`, r => `${r.issue_id} ${r.what} ${r.past ? 'overdue' : 'due soon'} (tenant ${r.tenant_id})`)],

  // 7 days: a callback can wait for its invoice before it fails
  ['callbacks_failed', 'order update(s) not accepted by the buyer app', () => rows(
    `SELECT id, ondc_order_id, to_status, callback FROM ondc_order_events
     WHERE (callback IN ('failed', 'nacked') AND created_at > NOW() - INTERVAL 7 DAY)
        OR (callback = 'pending' AND created_at < NOW() - INTERVAL 2 HOUR) ORDER BY id`,
    r => `${r.id} ${r.callback}`, r => `order ${r.ondc_order_id} ${r.to_status}: ${{ nacked: 'refused', failed: 'no answer', pending: 'waiting for over 2 hours' }[r.callback]}`)],

  ['log_push_failing', 'problem: ONDC does not get our transaction logs', async () => {
    const stats = takeLogPushStats(LOG_PUSH_SAMPLE);
    if (!stats) return null;
    return stats.failed / stats.total > LOG_PUSH_MAX_RATE ? [{ id: today(), text: `${stats.failed} of ${stats.total} pushes failed` }] : [];
  }],
];

const reported = new Map(CHECKS.map(([key]) => [key, new Set()]));

const runAlertChecks = async () => {
  for (const [key, title, find] of CHECKS) {
    try {
      const found = await find();
      if (!found) continue;
      const known = reported.get(key);
      const fresh = found.filter(f => !known.has(f.id));
      const more = fresh.length > 5 ? ` and ${fresh.length - 5} more` : '';
      // Not delivered, or held back for this hour: still new in the next run
      const told = !fresh.length
        || await alert(key, `${fresh.length} ${title}: ${fresh.slice(0, 5).map(f => f.text).join('; ')}${more}`);
      // What is over is forgotten, so it is reported when it comes back
      reported.set(key, new Set((told ? found : found.filter(f => known.has(f.id))).map(f => f.id)));
    } catch (e) {
      logger.error(`[Alerts] ${key} could not be checked: ${e.message}`);
    }
  }
};

const startAlerts = () => {
  cron.schedule('*/5 * * * *', () => withLock('alerts', runAlertChecks).catch(e => logger.error(`[Alerts] failed: ${e.message}`)));
  logger.info('[Alerts] Scheduler started (every 5 min)');
};

module.exports = { startAlerts, runAlertChecks };
