const crypto = require('crypto');
const cron = require('node-cron');
const fetch = require('node-fetch');
const { pool } = require('../config/database');
const { withLock } = require('../utils/withLock');
const { RETRY_MINUTES } = require('./cottkart/events');
const address = require('../utils/internalAddress');
const logger = require('../utils/logger');

// Notifications to a tenant's own system (docs/CONNECTOR_TASK_PLAN.md §4.4), addresses in table webhooks.
// Every delivery is one webhook_logs row: 'failed' until the tenant answered 2xx.

const EVENTS = ['order.confirmed', 'order.cancelled', 'order.returned', 'payment.received', 'igm.raised'];

// Returns the HTTP status
const post = async ({ url, secret, payload }) => {
  if (address.isInternalHost(new URL(url).hostname)) throw Object.assign(new Error('internal address'), { code: 'INTERNAL_ADDRESS' });
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = { 'Content-Type': 'application/json', 'X-Timestamp': timestamp };
  if (secret) headers['X-Signature'] = `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
  const res = await fetch(url, {
    method: 'POST', headers, body, agent: target => address.agents[target.protocol],
    redirect: 'manual', signal: AbortSignal.timeout(10000),
  });
  res.body.destroy(); // only the status counts
  return res.status;
};

// One attempt. Raising attempts first claims the row, so the same attempt is never made twice.
const deliver = async row => {
  const attempts = row.attempts + 1;
  const [claim] = await pool.query("UPDATE webhook_logs SET attempts = ? WHERE id = ? AND attempts = ? AND status = 'failed'",
    [attempts, row.id, row.attempts]);
  if (!claim.affectedRows) return;
  let status = null, problem = null;
  try {
    status = await post(row);
    if (status < 200 || status > 299) problem = `HTTP ${status}`;
  } catch (e) {
    problem = e.code || e.name; // the message can contain the tenant's URL
  }
  await pool.query('UPDATE webhook_logs SET status = ?, response_code = ? WHERE id = ?', [problem ? 'failed' : 'success', status, row.id]);
  if (problem) {
    const last = attempts > RETRY_MINUTES.length;
    logger[last ? 'error' : 'warn'](`Tenant webhook ${row.webhook_id} (${row.event}, log ${row.id}) ${last ? 'given up' : 'failed'}, attempt ${attempts}: ${problem}`,
      { tenant_id: row.tenant_id });
  }
};

// Tells the tenant about an event. Never throws, and a failed delivery is retried, so callers need not wait for it.
// The id depends only on the content: the same event emitted again is not sent again, and the receiver can check too.
const emitTenantEvent = async (tenantId, event, data) => {
  try {
    if (!EVENTS.includes(event)) throw new Error('unknown event');
    const [webhooks] = await pool.query('SELECT * FROM webhooks WHERE tenant_id = ? AND event = ? AND is_active = 1', [tenantId, event]);
    const id = crypto.createHash('sha256').update(JSON.stringify([event, data])).digest('hex').slice(0, 32);
    const payload = { id, event, timestamp: new Date().toISOString(), [event.startsWith('order.') ? 'order' : 'data']: data };
    await Promise.all(webhooks.map(async ({ id: webhookId, url, secret }) => {
      const [[sent]] = await pool.query(
        `SELECT 1 FROM webhook_logs WHERE webhook_id = ? AND event = ? AND created_at > NOW() - INTERVAL 1 DAY
         AND payload->>'$.id' = ? LIMIT 1`, [webhookId, event, id]);
      if (sent) return;
      const [{ insertId }] = await pool.query(
        "INSERT INTO webhook_logs (tenant_id, webhook_id, event, payload, status, attempts) VALUES (?, ?, ?, ?, 'failed', 0)",
        [tenantId, webhookId, event, JSON.stringify(payload)]);
      await deliver({ id: insertId, attempts: 0, tenant_id: tenantId, webhook_id: webhookId, event, payload, url, secret });
    }));
  } catch (e) {
    logger.error(`Tenant event ${event} failed: ${e.message}`, { tenant_id: tenantId });
  }
};

// Minutes after the event at which attempt 1, 2, ... is due. The first one only if we stopped before making it.
const DUE_AFTER = [1, ...RETRY_MINUTES.map((_, i) => RETRY_MINUTES.slice(0, i + 1).reduce((a, b) => a + b))];

// Job. Rows without an id in the payload are from before retries existed.
const retryTenantWebhooks = async () => {
  const [rows] = await pool.query(
    `SELECT l.id, l.attempts, l.tenant_id, l.webhook_id, l.event, l.payload, w.url, w.secret
     FROM webhook_logs l JOIN webhooks w ON w.id = l.webhook_id AND w.is_active = 1
     WHERE l.status = 'failed' AND l.created_at > NOW() - INTERVAL 1 DAY
       AND l.created_at <= NOW() - INTERVAL ELT(l.attempts + 1, ?) MINUTE AND l.payload->>'$.id' IS NOT NULL
     ORDER BY l.id LIMIT 50`, [DUE_AFTER]);
  await Promise.all(rows.map(row => deliver(row)
    .catch(e => logger.error(`Tenant webhook log ${row.id} could not be updated: ${e.message}`, { tenant_id: row.tenant_id }))));
};

const startTenantWebhooks = () => {
  cron.schedule('* * * * *', () => withLock('tenant_webhooks', retryTenantWebhooks)
    .catch(e => logger.error(`[TenantWebhooks] failed: ${e.message}`)));
  logger.info('[TenantWebhooks] Scheduler started (retries every minute)');
};

module.exports = { EVENTS, emitTenantEvent, retryTenantWebhooks, startTenantWebhooks };
