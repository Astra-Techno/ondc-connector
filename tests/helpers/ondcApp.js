// The real controllers on the test database. Only the outside world is faked:
// buyer apps (axios.post). Live orders need a fake CottKart too: see liveOrder.js.
const { resetDb } = require('./testDb');
Object.assign(process.env, { ONDC_SUBSCRIBER_ID: 'seller.example', ONDC_SUBSCRIBER_URL: 'https://seller.example',
  APP_ENC_KEY: process.env.APP_ENC_KEY || '00'.repeat(32) });
const axios = require('axios');
const { pool } = require('../../src/config/database');
const { runMigrations } = require('../../src/config/migrations');

const sent = [];                       // callbacks to buyer apps, in order
let buyerAnswer = () => ({ message: { ack: { status: 'ACK' } } });
axios.post = async (url, payload, options) => {
  if (payload?.context?.bap_uri && url.startsWith(payload.context.bap_uri)) {
    // Not enumerable, so tests that compare whole messages don't see the headers
    sent.push(Object.defineProperty(structuredClone(payload), 'headers', { value: options?.headers }));
    return { status: 200, data: await buyerAnswer(payload) };
  }
  return { status: 200, data: {} };
};

const CONTROLLERS = ['ondc.controller', 'order.controller', 'logistics.controller'].map(f => require.resolve(`../../src/controllers/${f}`));
// A fresh copy has empty in-memory caches, exactly like a restarted server
const startApp = () => {
  for (const id of CONTROLLERS) delete require.cache[id];
  return require('../../src/controllers/ondc.controller');
};

const seed = async () => {
  await resetDb(pool);
  await runMigrations();
  await pool.query("INSERT INTO tenants (id, name, slug, status, ondc_live) VALUES (1, 'T', 't', 'active', 1)");
  await pool.query("INSERT INTO tenant_ondc_config (tenant_id, subscriber_id, subscriber_url, unique_key_id, signing_public_key, signing_private_key, encryption_public_key, encryption_private_key, is_active) VALUES (1, 'seller.example', 'https://seller.example', 'k0', '', '', '', '', 1)");
  // Vendor row id 5 and the CottKart vendor called "5" are different shops
  await pool.query(`INSERT INTO vendors (id, tenant_id, external_vendor_id, business_name, status) VALUES
    (1, 1, '5', 'Shop Five', 'active'), (5, 1, '9', 'Shop Nine', 'active'), (6, 1, '7', 'Closed Shop', 'suspended')`);
  await pool.query(`INSERT INTO products (tenant_id, vendor_id, external_product_id, name, price, stock, is_active) VALUES
    (1, 1, 'P5', 'Rice', 100, 10, 1), (1, 5, 'P9', 'Dal', 80, 10, 1), (1, 1, 'OFF', 'Old rice', 10, 10, 0), (1, 1, 'ZERO', 'Sold out', 10, 0, 1)`);
};

const context = (over = {}) => ({ domain: 'ONDC:RET10', core_version: '1.2.0', country: 'IND', city: 'std:044',
  bap_id: 'buyer.example', bap_uri: 'https://buyer.example', bpp_id: 'seller.example',
  transaction_id: 'txn-1', message_id: 'msg-1', timestamp: new Date().toISOString(), ...over });
const order = (over = {}) => ({ id: 'order-1', provider: { id: '5', locations: [{ id: 'l1' }] },
  items: [{ id: 'P5', quantity: { count: 2 }, fulfillment_id: 'f1' }], billing: { name: 'Asha', phone: '9000000000' },
  fulfillments: [{ id: 'f1', type: 'Delivery', end: { location: { gps: '13.08,80.27', address: { area_code: '600001' } } } }],
  quote: { price: { currency: 'INR', value: '260.40' }, breakup: [] }, payment: { type: 'ON-ORDER' }, ...over });

const settle = () => new Promise(r => setTimeout(r, 250));
// Runs a handler, waits for its background work, and returns the direct (ACK/NACK) answer
const call = async (handler, message, ctx = context()) => {
  const res = { status() { return this; }, json(body) { this.body = body; return this; } };
  await handler({ body: { context: ctx, message } }, res);
  await settle();
  return res.body;
};
const reset = ({ keepAnswer = false } = {}) => { sent.length = 0; if (!keepAnswer) buyerAnswer = () => ({ message: { ack: { status: 'ACK' } } }); };

// Points tenant 1 at a fake CottKart (tests/fixtures/fakeCottkart.js)
const linkCottkart = fake => require('../../scripts/set-cottkart-config').setConfig('t',
  { baseUrl: fake.baseUrl, apiKey: fake.apiKey, secret: fake.secret, contract: fake.contract || '2',
    bank: '{"beneficiary_name":"Test","account_no":"111","ifsc":"TEST0000001","bank_name":"Test Bank","branch_name":"Main"}' });

module.exports = { linkCottkart, pool, sent, startApp, seed, context, order, call, settle, reset,
  setBuyerAnswer: fn => { buyerAnswer = fn; } };
