// Calls to CottKart that must happen even if it is down now: release, cancel, returns, complaints, settlements.
// A job may run twice after a crash, so every call and handler must be safe to repeat.
const { pool } = require('../../config/database');
const { cottkartClient } = require('./client');
const logger = require('../../utils/logger');

// Seconds before each retry: 10 tries over about 13 hours
const BACKOFF = [30, 60, 120, 300, 600, 1800, 3600, 14400, 28800];
const MAX_TRIES = BACKOFF.length + 1;
// Longer than any call plus its callbacks to the buyer app; after that its worker must have crashed
const STUCK_MINUTES = 5;

// shortcut: this many orders at once, so a buyer app that hangs on more of them still delays the rest; then limit per receiver.
// The database pool has 10 connections, and requests need some too.
const PARALLEL = 5;

const handlers = new Map();

// call: the CottKart call ('B2a'), made with the job's params and body, or (row, client) => answer.
// onDone(row, answer) runs after it, onDead(row, err) after the last try. Both are optional.
// final: why a dead job of this kind can't be retried, when onDead already did something else instead.
// row = the cottkart_outbox row: ondc_ref, tenant_id, params, payload, attempts.
const registerOutbox = (kind, handler) => handlers.set(kind, handler);

// The same tenant, kind and dedupeKey is queued once, ever. Pass conn to queue inside a transaction.
const enqueue = async ({ tenantId, kind, ref, dedupeKey, params = null, body = null }, conn = pool) => {
  if (!handlers.has(kind)) throw new Error(`outbox: nobody registered "${kind}"`);
  await conn.query(
    `INSERT INTO cottkart_outbox (tenant_id, kind, ondc_ref, dedupe_key, params, payload) VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE id = id`,
    [tenantId, kind, ref, dedupeKey, params && JSON.stringify(params), body && JSON.stringify(body)]);
};

const finish = (row, status, error = null, retryIn = 0) => pool.query(
  `UPDATE cottkart_outbox SET status = ?, last_error = ?, next_attempt_at = NOW() + INTERVAL ? SECOND WHERE id = ?`,
  [status, error && String(error).slice(0, 1000), retryIn, row.id]);

const runJob = async row => {
  const { call, onDone, onDead } = handlers.get(row.kind);
  const name = `outbox ${row.kind} ${row.ondc_ref} (tenant ${row.tenant_id})`;
  let failure;
  if (row.attempts > MAX_TRIES) {
    failure = new Error('the worker stopped during the last try');
  } else {
    try {
      const client = await cottkartClient(row.tenant_id);
      const answer = typeof call === 'string'
        ? await client.call(call, { params: row.params || {}, body: row.payload || undefined })
        : await call(row, client);
      await onDone?.(row, answer);
      await finish(row, 'done');
      return;
    } catch (e) { failure = e; }
  }

  // CottKart said no (4xx): asking again won't help. 429 only means "later", and 401 and 403 that our key is wrong:
  // that is repaired by a person, and no reason to cancel orders.
  const hopeless = failure.retryable === false && ![401, 403, 429].includes(failure.status);
  if (!hopeless && row.attempts < MAX_TRIES) {
    logger.warn(`${name}: try ${row.attempts}/${MAX_TRIES} failed: ${failure.message}`);
    await finish(row, 'pending', failure.message, BACKOFF[row.attempts - 1]);
    return;
  }
  logger.error(`${name}: given up after ${row.attempts} tries: ${failure.message}`);
  try {
    await onDead?.(row, failure);
  } catch (e) {
    logger.error(`${name}: the clean-up failed, trying again later: ${e.message}`);
    await finish(row, 'pending', `clean-up: ${e.message}`, BACKOFF.at(-1));
    return;
  }
  await finish(row, 'dead', failure.message);
};

// Runs every job that is due: one after the other for the same order and its complaints, other orders next to it.
// Safe with several workers: a job belongs to whoever raises its attempts first.
const runOutbox = async () => {
  if (!handlers.size) return;
  const [due] = await pool.query(
    `SELECT o.id, o.attempts, CONCAT(o.tenant_id, ' ', COALESCE(i.order_id, o.ondc_ref)) AS about FROM cottkart_outbox o
     LEFT JOIN issue_grievances i ON o.kind LIKE 'complaint%' AND i.tenant_id = o.tenant_id AND i.issue_id = o.ondc_ref
     WHERE o.kind IN (?) AND ((o.status = 'pending' AND o.next_attempt_at <= NOW())
        OR (o.status = 'processing' AND o.updated_at < NOW() - INTERVAL ? MINUTE))
     ORDER BY o.id LIMIT 100`, [[...handlers.keys()], STUCK_MINUTES]);
  const waiting = [...Map.groupBy(due, job => job.about).values()];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (waiting.length) await runJobs(waiting.shift());
  }));
};

const runJobs = async due => {
  for (const { id, attempts } of due) {
    const [claim] = await pool.query(
      `UPDATE cottkart_outbox SET status = 'processing', attempts = attempts + 1, updated_at = NOW()
       WHERE id = ? AND attempts = ? AND status IN ('pending', 'processing')`, [id, attempts]);
    if (!claim.affectedRows) continue;
    const [[row]] = await pool.query('SELECT * FROM cottkart_outbox WHERE id = ?', [id]);
    await runJob(row);
  }
};

const finalReason = kind => handlers.get(kind)?.final || null;

// A person asks for it again. False when the job is not dead, so a second click does nothing.
const retryJob = async (tenantId, id) => {
  const [[row]] = await pool.query("SELECT kind FROM cottkart_outbox WHERE id = ? AND tenant_id = ? AND status = 'dead'", [id, tenantId]);
  if (!row || finalReason(row.kind)) return false;
  const [result] = await pool.query(
    "UPDATE cottkart_outbox SET status = 'pending', attempts = 0, next_attempt_at = NOW(), last_error = NULL WHERE id = ? AND status = 'dead'", [id]);
  return result.affectedRows > 0;
};

module.exports = { enqueue, registerOutbox, runOutbox, retryJob, finalReason, MAX_TRIES };
