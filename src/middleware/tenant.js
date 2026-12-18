const rateLimit = require('express-rate-limit');
const { pool } = require('../config/database');
const { hashApiKey } = require('../utils/apiKey');
const logger = require('../utils/logger');

// The limit per address in server.js comes first; this one holds when a key is used from many addresses
const limitPerKey = rateLimit({
  windowMs: 60 * 1000, max: 300, keyGenerator: req => req.keyHash,
  message: { success: false, message: 'Too many requests' },
});

const resolveTenant = async (req, res, next) => {
  try {
    const apiKey = req.headers['x-api-key'];

    if (!apiKey) {
      return res.status(401).json({ success: false, message: 'API key required' });
    }

    req.keyHash = hashApiKey(apiKey);
    const [rows] = await pool.query(`
      SELECT t.* FROM tenants t
      JOIN api_keys ak ON ak.tenant_id = t.id
      WHERE ak.key_hash = ? AND ak.is_active = 1 AND t.status = 'active'
        AND (ak.expires_at IS NULL OR ak.expires_at > NOW())
    `, [req.keyHash]);

    if (!rows.length) {
      return res.status(401).json({ success: false, message: 'Invalid API key' });
    }

    req.tenant = rows[0];
    pool.query('UPDATE api_keys SET last_used_at = NOW() WHERE key_hash = ? AND (last_used_at IS NULL OR last_used_at < NOW() - INTERVAL 5 MINUTE)',
      [req.keyHash]).catch(e => logger.warn(`last_used_at not saved: ${e.message}`));

    const [configRows] = await pool.query(
      'SELECT * FROM tenant_ondc_config WHERE tenant_id = ? AND is_active = 1',
      [rows[0].id]
    );
    req.ondcConfig = configRows[0] || null;

    return limitPerKey(req, res, next);
  } catch (err) {
    logger.error('Tenant middleware failed:', err.message);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

module.exports = { resolveTenant };
