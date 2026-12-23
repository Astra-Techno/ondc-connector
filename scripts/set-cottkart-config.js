'use strict';
// Stores one tenant's CottKart settings, encrypted. Values come from the environment, not the command
// line, so they don't end up in the shell history:
//   COTTKART_BASE_URL, COTTKART_API_KEY, COTTKART_SECRET, SETTLEMENT_BANK_JSON (optional:
//   {"beneficiary_name":"","account_no":"","ifsc":"","bank_name":"","branch_name":""})
//   node -r dotenv/config scripts/set-cottkart-config.js <tenant slug>
const { pool } = require('../src/config/database');
const { loadAppConfig } = require('../src/config/appConfig');
const { encrypt } = require('../src/utils/secretBox');

// contract: '2.1' (the real CottKart API) or '2' (our own older draft, spoken by the test fake)
const setConfig = async (slug, { baseUrl, apiKey, secret, bank, contract = '2.1' }) => {
  for (const [name, value] of Object.entries({ slug, baseUrl, apiKey, secret })) if (!value) throw new Error(`${name} is missing`);
  if (!['2', '2.1'].includes(contract)) throw new Error(`contract must be 2 or 2.1, not ${contract}`);
  if (bank) bank = JSON.stringify(JSON.parse(bank));
  const [result] = await pool.query(
    `UPDATE tenant_ondc_config c JOIN tenants t ON t.id = c.tenant_id
     SET c.cottkart_base_url = ?, c.cottkart_api_key_enc = ?, c.cottkart_webhook_secret_enc = ?,
         c.settlement_bank_json_enc = COALESCE(?, c.settlement_bank_json_enc), c.cottkart_contract = ?
     WHERE t.slug = ? AND c.is_active = 1`,
    [baseUrl, encrypt(apiKey), encrypt(secret), bank ? encrypt(bank) : null, contract, slug]);
  if (!result.affectedRows) throw new Error(`no active ONDC config for tenant "${slug}"`);
};

module.exports = { setConfig };

if (require.main === module) {
  const e = process.env;
  // APP_ENC_KEY is in table app_config, which the first start of the server makes
  loadAppConfig().then(() => setConfig(process.argv[2], { baseUrl: e.COTTKART_BASE_URL, apiKey: e.COTTKART_API_KEY, secret: e.COTTKART_SECRET, bank: e.SETTLEMENT_BANK_JSON }))
    .then(() => { console.log('saved'); process.exit(0); }, err => { console.error(err.message); process.exit(1); });
}
