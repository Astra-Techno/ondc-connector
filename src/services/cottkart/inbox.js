const crypto = require('crypto');
const { pool } = require('../../config/database');
const { decrypt } = require('../../utils/secretBox');
const { handlerFor, RETRY_MINUTES } = require('./events');
const { retryCallbacks } = require('../ondc/orderEvents');
const logger = require('../../utils/logger');
const { toEvents } = require('./contract21');
require('./handlers');

// Webhooks from CottKart (docs/CONNECTOR_TASK_PLAN.md §4): receiveWebhook stores an event, runInbox handles it later.

const WINDOW_SECONDS = 300;
const MAX_BODY = 1024 * 1024;
const NO_HANDLER = 'no handler for this event';

// Events with the same entity are handled one after the other. All events of an order share its CottKart id,
// the only id that every one of them carries.
const ENTITY = {
  stock:      d => [d.product_id, d.variant_id].filter(v => v != null).join('-'),
  product:    d => d.product_id ?? d.id,
  vendor:     d => d.vendor_id ?? d.id,
  order:      d => d.cottkart_order_id ?? d.ondc_order_id,
  return:     d => d.return_request_id ?? d.ondc_return_id,
  complaint:  d => d.complaint_id ?? d.ondc_issue_id,
  settlement: d => d.payout_id,
};
const ENTITY_OF_EVENT = { shipment: 'order', invoice: 'order', refund: 'order' };
const entityOf = (event, data) => {
  const prefix = event.split('.')[0];
  const type = ENTITY_OF_EVENT[prefix] || prefix;
  const id = Object.hasOwn(ENTITY, type) ? ENTITY[type](data) : null;
  return ['string', 'number'].includes(typeof id) && id !== '' ? [type, String(id)] : [null, null];
};

// Unix seconds or ISO text. A missing, broken or future time becomes "now": a future one would make later events look stale.
const toDate = value => {
  const date = new Date(typeof value === 'number' ? value * 1000 : value || NaN);
  return date.getTime() > 0 && date <= new Date() ? date : new Date();
};

const receiveWebhook = async (req, res) => {
  // The same answer for an unknown tenant, a tenant without settings and a bad signature
  const refuse = () => res.status(401).json({ error: 'Unauthorized' });
  try {
    const [[tenant]] = await pool.query(
      `SELECT t.id, c.cottkart_webhook_secret_enc AS secret_enc, c.cottkart_contract AS contract
       FROM tenants t JOIN tenant_ondc_config c ON c.tenant_id = t.id AND c.is_active = 1
       WHERE t.slug = ? AND t.status = 'active' LIMIT 1`, [req.get('X-Tenant-Key') || req.get('X-Client-Code') || '']);
    let secret = null;
    try {
      if (tenant?.secret_enc) secret = decrypt(tenant.secret_enc);
    } catch (e) {
      logger.error(`Webhook secret of tenant ${tenant.id} cannot be read: ${e.message}`);
    }

    const timestamp = req.get('X-CottKart-Timestamp') || '';
    const expected = Buffer.from('sha256=' + crypto.createHmac('sha256', secret || crypto.randomBytes(32))
      .update(`${timestamp}.`).update(req.rawBody || '').digest('hex'));
    const given = Buffer.from(req.get('X-CottKart-Signature') || '');
    const valid = given.length === expected.length && crypto.timingSafeEqual(given, expected);
    if (!secret || !valid) {
      logger.warn('CottKart webhook refused: unknown tenant or bad signature');
      return refuse();
    }
    if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) <= WINDOW_SECONDS)) {
      logger.warn(`CottKart webhook refused: timestamp ${timestamp.slice(0, 20)} is outside the window (tenant ${tenant.id})`);
      return refuse();
    }

    // Id and name come from the signed body; the headers that repeat them are not covered by the signature
    const { event_id, event, data } = req.body || {};
    const text = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max;
    // 191: a 2.1 id can get a suffix (":invoice") and still fit the 200-character column
    if (!text(event_id, tenant.contract === '2.1' ? 191 : 100) || !text(event, 60) || !data || typeof data !== 'object' || Array.isArray(data)) {
      return res.status(400).json({ error: 'event_id, event and data are required' });
    }
    if (req.rawBody.length > MAX_BODY) return res.status(413).json({ error: 'Too large' });

    // A 2.1 event becomes one or more of ours; each is stored on its own
    let stored = 0;
    for (const body of tenant.contract === '2.1' ? toEvents(req.body) : [req.body]) {
      const [entityType, entityId] = entityOf(body.event, body.data);
      if (entityId?.length > 255) return res.status(413).json({ error: 'Too large' });
      const changedAt = toDate(body.entity_updated_at || body.occurred_at);
      try {
        await pool.query(
          `INSERT INTO cottkart_events (tenant_id, event_id, event, entity_type, entity_id, entity_updated_at, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [tenant.id, body.event_id, body.event, entityType, entityId, changedAt, JSON.stringify(body)]);
        stored++;
      } catch (e) {
        if (e.code !== 'ER_DUP_ENTRY') throw e;
      }
    }
    return res.json(stored ? { received: true } : { duplicate: true });
  } catch (e) {
    logger.error(`CottKart webhook not stored: ${e.message}`);
    return res.status(503).json({ error: 'Try again later' }); // CottKart sends it again
  }
};

// The next event of every entity, if it is due. A 'processing' one is due again when its lease is over (we crashed).
const DUE = `
  SELECT e.* FROM cottkart_events e
  WHERE e.status IN ('received', 'failed', 'processing') AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= NOW())
    AND NOT EXISTS (
      SELECT 1 FROM cottkart_events b
      WHERE b.tenant_id = e.tenant_id AND b.entity_type = e.entity_type AND b.entity_id = e.entity_id AND b.id <> e.id
        AND b.status IN ('received', 'failed', 'processing')
        AND (b.entity_updated_at < e.entity_updated_at OR (b.entity_updated_at = e.entity_updated_at AND b.id < e.id)
             OR (b.status = 'processing' AND b.next_attempt_at > NOW())))
  ORDER BY e.id LIMIT 20`;

const isStale = async e => {
  if (!['stock', 'product', 'vendor'].includes(e.entity_type)) return false;
  const [[newer]] = await pool.query(
    `SELECT 1 FROM cottkart_events WHERE tenant_id = ? AND entity_type = ? AND entity_id = ?
     AND status = 'done' AND entity_updated_at > ? LIMIT 1`,
    [e.tenant_id, e.entity_type, e.entity_id, e.entity_updated_at]);
  return !!newer;
};

// Returns the new status and what to store with it
const handle = async (e, attempts) => {
  const name = `CottKart event ${e.event_id} (${e.event}, ${e.entity_type} ${e.entity_id}, tenant ${e.tenant_id})`;
  try {
    // Not retried, so it can't hold back other events of the same order. requeueUnhandled picks it up once a handler exists.
    const handler = handlerFor(e.event);
    if (!handler) throw Object.assign(new Error(NO_HANDLER), { permanent: true });
    if (attempts > RETRY_MINUTES.length + 1) throw new Error('the server stopped each time while handling it');
    if (await isStale(e)) return { status: 'skipped_stale' };
    const { event_id, event, occurred_at, entity_updated_at, data } = e.payload;
    await handler(data, { tenantId: e.tenant_id, event_id, event, occurred_at, entity_updated_at });
    return { status: 'done' };
  } catch (err) {
    const error = String(err.message || err);
    if (err.permanent || attempts > RETRY_MINUTES.length) {
      logger.error(`${name} is dead after ${attempts} attempt(s): ${error}`);
      return { status: 'dead', error };
    }
    logger.warn(`${name} failed, attempt ${attempts}: ${error}`);
    return { status: 'failed', error, retryMinutes: RETRY_MINUTES[attempts - 1] };
  }
};

// Takes the event, unless another worker was faster. Returns whether it was ours.
const processEvent = async e => {
  const attempts = e.attempts + 1;
  const [claim] = await pool.query(
    `UPDATE cottkart_events SET status = 'processing', attempts = ?, next_attempt_at = NOW() + INTERVAL 5 MINUTE
     WHERE id = ? AND status = ? AND attempts = ?`, [attempts, e.id, e.status, e.attempts]);
  if (!claim.affectedRows) return false;
  const { status, error = null, retryMinutes = null } = await handle(e, attempts);
  await pool.query(
    `UPDATE cottkart_events SET status = ?, last_error = ?, next_attempt_at = NOW() + INTERVAL ? MINUTE,
       processed_at = IF(? = 'failed', NULL, NOW())
     WHERE id = ? AND status = 'processing' AND attempts = ?`, [status, error, retryMinutes, status, e.id, attempts]);
  return true;
};

// Safe to run many times at once: the claim in processEvent replaces the GET_LOCK other jobs use,
// so one slow buyer app or CottKart call doesn't stop the events of everyone else.
const runInbox = async () => {
  for (;;) {
    const [due] = await pool.query(DUE);
    const done = await Promise.all(due.map(e => processEvent(e).catch(err => {
      logger.error(`CottKart event ${e.event_id} could not be updated: ${err.message}`);
      return false;
    })));
    if (!done.some(Boolean)) return;
  }
};

// After a deploy that adds a handler, events that arrived before it are handled after all
const requeueUnhandled = async () => {
  const [rows] = await pool.query("SELECT DISTINCT event FROM cottkart_events WHERE status = 'dead' AND last_error = ?", [NO_HANDLER]);
  const known = rows.map(r => r.event).filter(handlerFor);
  if (!known.length) return;
  await pool.query(
    `UPDATE cottkart_events SET status = 'received', attempts = 0, next_attempt_at = NULL, last_error = NULL, processed_at = NULL
     WHERE status = 'dead' AND last_error = ? AND event IN (?)`, [NO_HANDLER, known]);
  logger.info(`CottKart events handled after all: ${known.join(', ')}`);
};

// A person asks for it again. False when the event is not dead, so a second click does nothing.
const retryEvent = async (tenantId, id) => {
  const [result] = await pool.query(
    `UPDATE cottkart_events SET status = 'received', attempts = 0, next_attempt_at = NULL, last_error = NULL, processed_at = NULL
     WHERE id = ? AND tenant_id = ? AND status = 'dead'`, [id, tenantId]);
  return result.affectedRows > 0;
};

const startInbox = () => {
  const logged = (name, job) => job().catch(e => logger.error(`[Inbox] ${name} failed: ${e.message}`));
  logged('requeue', requeueUnhandled);
  setInterval(() => {
    logged('webhooks', runInbox);
    logged('callbacks', retryCallbacks);
  }, 5000);
  logger.info('[Inbox] Scheduler started (every 5 s)');
};

module.exports = { receiveWebhook, runInbox, requeueUnhandled, retryEvent, startInbox };
