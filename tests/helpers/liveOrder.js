// Live orders for tests: the seeded shop linked to a fake CottKart that sells the same products.
const Module = require('module');
const h = require('./ondcApp');
const { startFakeCottkart } = require('../fixtures/fakeCottkart');

// The real orderEvents, with the moves written down and a way to let one fail.
const moves = [];
let moveFails = 0;
const load = Module._load;
Module._load = function (request, ...rest) {
  const real = load.call(this, request, ...rest);
  if (request !== './orderEvents') return real;
  return { ...real, moveOrder: async (id, status, opts) => {
    if (moveFails > 0) { moveFails--; throw new Error('stopped before the order was moved'); }
    moves.push([id, status, opts]);
    return real.moveOrder(id, status, opts);
  } };
};

const product = (id, over = {}) => ({ id, vendor_id: 5, name: `Product ${id}`, price: 100, mrp: 120, stock: 10, variants: [],
  status: 'active', deleted_at: null, updated_at: '2026-12-01T00:00:00Z', ...over });

// Seeds the database and links tenant 1 to a new fake CottKart. Connector item P5 is CottKart product 5.
const startLive = async () => {
  await h.seed();
  await h.pool.query(`UPDATE vendors SET gstin = '33ABCDE1234F1Z5', gps = '13.0500,80.2500', phone = '9000000005', email = 'shop@example.com',
    address = '1 Test Street', city = 'Chennai', state = 'Tamil Nadu', pincode = '600001', prep_time_minutes = 60`);
  await h.pool.query("INSERT INTO products (tenant_id, vendor_id, external_product_id, name, price, stock, is_active) VALUES (1, 1, 'P11', 'Sold out', 10, 0, 1), (1, 1, 'P6', 'Salt', 20, 10, 1)");
  const fake = await startFakeCottkart({ products: [product(5), product(6, { price: 20 }), product(9, { price: 80 }), product(11, { price: 10, stock: 0 })] });
  await h.linkCottkart(fake);
  return fake;
};

const clean = async fake => {
  await h.settle(); // background work of the last test
  for (const table of ['ondc_orders', 'ondc_quotes', 'cottkart_outbox', 'ondc_order_events', 'ondc_returns']) await h.pool.query(`DELETE FROM ${table}`);
  fake.calls.length = 0; fake.orders.clear(); fake.queued = {};
  for (const p of fake.products) p.stock = p.id === 11 ? 0 : 10;
  moves.length = 0; moveFails = 0;
  h.reset();
};

// 2 x 100 + 40 delivery: what the fake CottKart asks for h.order()
const liveOrder = (over = {}) => h.order({ quote: { price: { currency: 'INR', value: '240.00' }, breakup: [] }, ...over });

// /init and /confirm, like a buyer app. Returns the direct answer to /confirm; h.sent holds only what came after it.
const confirmLive = async (app, over = {}, ctx = h.context()) => {
  await h.call(app.handleInit, { order: liveOrder(over) }, ctx);
  h.reset({ keepAnswer: true });
  return h.call(app.handleConfirm, { order: liveOrder(over) }, ctx);
};

const orderRow = async (id = 'order-1') => (await h.pool.query('SELECT * FROM ondc_orders WHERE ondc_order_id = ?', [id]))[0][0];
const calls = (fake, name) => fake.calls.filter(c => c.name === name);

module.exports = { startLive, clean, liveOrder, confirmLive, orderRow, calls, moves, failNextMove: () => { moveFails = 1; } };
