const { pool } = require('../config/database');
const { success, error } = require('../utils/response');
const { EVENTS: validEvents } = require('../services/tenantWebhooks');
const { isInternalHost } = require('../utils/internalAddress');

const createWebhook = async (req, res) => {
  try {
    const tenant = req.tenant;
    const { event, url, secret } = req.body;

    if (!validEvents.includes(event)) {
      return error(res, `Invalid event. Valid: ${validEvents.join(', ')}`, 400);
    }

    const target = URL.canParse(url) ? new URL(url) : null;
    if (!['http:', 'https:'].includes(target?.protocol) || isInternalHost(target.hostname)) {
      return error(res, 'url must be a public http(s) address', 400);
    }

    const [result] = await pool.query(
      'INSERT INTO webhooks (tenant_id, event, url, secret) VALUES (?, ?, ?, ?)',
      [tenant.id, event, url, secret || null]
    );

    return success(res, { id: result.insertId, event, url }, 'Webhook created', 201);
  } catch (err) {
    return error(res, err.message);
  }
};

const getWebhooks = async (req, res) => {
  try {
    const [webhooks] = await pool.query(
      `SELECT w.id, w.event, w.url, w.is_active, w.created_at,
              l.created_at AS last_triggered_at, l.status AS last_status, l.response_code AS last_response_code
       FROM webhooks w LEFT JOIN webhook_logs l ON l.id = (SELECT MAX(id) FROM webhook_logs WHERE webhook_id = w.id)
       WHERE w.tenant_id = ? ORDER BY w.id`,
      [req.tenant.id]
    );
    return success(res, webhooks);
  } catch (err) {
    return error(res, err.message);
  }
};

const deleteWebhook = async (req, res) => {
  try {
    await pool.query(
      'DELETE FROM webhooks WHERE tenant_id = ? AND id = ?',
      [req.tenant.id, req.params.id]
    );
    return success(res, null, 'Webhook deleted');
  } catch (err) {
    return error(res, err.message);
  }
};

module.exports = { createWebhook, getWebhooks, deleteWebhook };
