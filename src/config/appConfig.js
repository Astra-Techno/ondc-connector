const crypto = require('crypto');
const { pool } = require('./database');
const logger = require('../utils/logger');

const fromEnv = { ...process.env }; // before the table is loaded over it
const GENERATED = ['APP_ENC_KEY', 'ADMIN_TOKEN'];

// Puts the settings of table app_config into process.env; a filled-in row wins over .env. Random secrets that are set
// nowhere are made here, once. Never logs a value.
// shortcut: for settings that are read when used. Names read while a file loads (ONDC_CERT_BAP_IDS, ONDC_ANALYTICS_URL, DB_*, PORT) stay in .env.
const loadAppConfig = async () => {
  for (const key of GENERATED) {
    if (process.env[key]) continue;
    // Only fills an empty row, so two processes that start together end up with the same value
    const [made] = await pool.query("UPDATE app_config SET config_value = ? WHERE config_key = ? AND TRIM(config_value) = ''",
      [crypto.randomBytes(32).toString('hex'), key]);
    if (made.affectedRows) logger.info(`app_config: made a new ${key}`);
  }
  const [rows] = await pool.query('SELECT config_key, config_value FROM app_config');
  for (const { config_key, config_value } of rows) if (config_value.trim()) process.env[config_key] = config_value.trim();
};

const matches = re => value => value === '' || re.test(value);
// What the dashboard may change. secret: never sent back, only whether it is set.
const EDITABLE = {
  GRO_PHONE: { ok: matches(/^\+?\d{10,13}$/), rule: 'a phone number of 10 to 13 digits' },
  GRO_EMAIL: { ok: matches(/^[^\s@]+@[^\s@]+\.[^\s@]+$/), rule: 'an email address' },
  ALERT_WEBHOOK_URL: { ok: value => value === '' || (/^https:\/\//.test(value) && URL.canParse(value)), rule: 'an https address', secret: true },
  ONDC_SIGNATURE_MODE: { ok: matches(/^(off|log|enforce)$/), rule: 'off, log or enforce' },
  ADMIN_TOKEN: { ok: value => /^[\x21-\x7e]{20,200}$/.test(value), rule: '20 to 200 characters without spaces', secret: true },
};

// Shows what is in use now, also when it comes from .env
const listAppConfig = async () => [
  ...Object.entries(EDITABLE).map(([key, { secret }]) => ({ key, is_set: !!process.env[key], ...(secret ? {} : { value: process.env[key] || '' }) })),
  { key: 'APP_ENC_KEY', is_set: !!process.env.APP_ENC_KEY },
];

// All or nothing, and in use at once.
// shortcut: only in this process; with several (DEPLOY.md section 6) restart the others after a change.
const saveAppConfig = async changes => {
  const rows = Object.entries(changes || {}).map(([key, value]) => {
    const setting = Object.hasOwn(EDITABLE, key) && EDITABLE[key];
    const text = typeof value === 'string' ? value.trim() : null;
    const problem = !setting ? `${key} can't be changed here` : text === null || !setting.ok(text) ? `${key} must be ${setting.rule}` : null;
    if (problem) throw Object.assign(new Error(problem), { invalid: true });
    return [key, text];
  });
  if (!rows.length) throw Object.assign(new Error('nothing to save'), { invalid: true });
  await pool.query('INSERT INTO app_config (config_key, config_value) VALUES ? ON DUPLICATE KEY UPDATE config_value = VALUES(config_value)', [rows]);
  for (const [key, value] of rows) {
    if (value || fromEnv[key]) process.env[key] = value || fromEnv[key];
    else delete process.env[key];
  }
  logger.info(`app_config changed: ${rows.map(([key]) => key).join(', ')}`);
};

module.exports = { loadAppConfig, listAppConfig, saveAppConfig };
