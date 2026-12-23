'use strict';
// In-memory CottKart: the API of docs/CONNECTOR_TASK_PLAN.md §3 and the webhooks of §4.
const http = require('node:http');
const crypto = require('node:crypto');

const sign = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

// Times are unix seconds, as in the real API. Both pass src/services/ondc/catalogValidator.js.
const UPDATED = Date.parse('2026-12-01T00:00:00Z') / 1000;
const VENDOR = {
  id: 1, store_name: 'Test Store', slug: 'test-store', status: 'active', kyc_status: 'verified',
  ondc_opt_in: true, ondc_terms_accepted_at: UPDATED, gstin: '33ABCDE1234F1Z5', pan_verified: true, bank_verified: true,
  fssai_number: '10020042000001', fssai_valid_to: '2099-12-31', fssai_doc_verified: true,
  address: { line1: '1 Test Street', line2: '', locality: 'T Nagar', city: 'Chennai', state: 'Tamil Nadu', pincode: '600017' },
  gps: { lat: 13.0418, lng: 80.2341 }, phone: '9000000001', email: 'store@example.com',
  support: { name: 'Test Support', phone: '9000000002', email: 'support@example.com' },
  store_hours: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((day) => ({ day, open: '09:00', close: '21:00' })), holidays: ['2027-01-26'],
  serviceability: { type: 'pincode', radius_km: null, pincodes: ['600001', '600017'] }, prep_time_minutes: 60,
  logo_url: 'https://img.example/store.png', updated_at: UPDATED,
};
const PRODUCT = {
  id: 10, vendor_id: 1, name: 'Honey', short_desc: 'Raw honey', long_desc: 'Raw forest honey in a glass jar',
  category_id: 1, category_path: 'Food', ondc_category: 'Foodgrains', brand: 'Test Brand', hsn_code: '0409', gst_rate: 5,
  price: 250, mrp: 299, sale_price: null, sale_from: null, sale_to: null, stock: 5, unit: 'jar', net_quantity: { value: 500, unit: 'gram' },
  images: ['https://img.example/honey.webp'], is_veg: true, is_returnable: true, return_window_days: 7, is_cancellable: true,
  cod_available: true, time_to_ship_minutes: 1440,
  food: { manufacturer_name: 'Test Foods', manufacturer_address: '2 Test Road, Chennai 600001', country_of_origin: 'IND', ingredients: 'Honey',
    nutritional_info: 'Energy(KCal)-(per 100g) 304', additives_info: 'None', allergens: 'None', shelf_life: '12 months', best_before: null },
  variants: [], status: 'active', approval_status: 'approved', deleted_at: null, updated_at: UPDATED,
};

const startFakeCottkart = async ({ apiKey = 'key', secret = 'secret', tenantKey = 't', vendors = [VENDOR], products = [PRODUCT] } = {}) => {
  const fake = { apiKey, secret, calls: [], orders: new Map(), queued: {}, vendors: structuredClone(vendors), products: structuredClone(products) };
  // Next answer for one call, e.g. fake.next('B2', { status: 500 }), { body } or { hang: true } for a timeout.
  fake.next = (call, answer) => { (fake.queued[call] ??= []).push(answer); };

  const fail = (status, code) => ({ status, body: { error: { code, message: code, details: {} } } });
  const list = (rows, query) => {
    const page = Number(query.get('page') || 1), size = Math.min(Number(query.get('per_page') || 200), 200);
    const hit = rows.filter((r) => (!query.get('updated_since') || r.updated_at >= Number(query.get('updated_since')))
      && (!query.get('ondc_opt_in') || r.ondc_opt_in)
      && (!query.get('vendor_id') || String(r.vendor_id) === query.get('vendor_id')));
    return { body: { data: hit.slice((page - 1) * size, page * size), page, total: hit.length } };
  };
  const byId = (rows, id) => { const row = rows.find((r) => String(r.id) === id); return row ? { body: row } : fail(404, 'NOT_FOUND'); };
  const withOrder = (id, fn) => { const order = [...fake.orders.values()].find((o) => o.cottkart_order_id === id); return order ? { body: fn(order) } : fail(404, 'NOT_FOUND'); };
  const product = (id) => fake.products.find((p) => String(p.id) === String(id));

  const routes = [
    ['A1', 'GET', /^\/vendors$/, (_, q) => list(fake.vendors, q)],
    ['A2', 'GET', /^\/vendors\/([^/]+)$/, ([id]) => byId(fake.vendors, id)],
    ['A3', 'GET', /^\/products$/, (_, q) => list(fake.products.filter((p) => q.get('include_deleted') === '1' || !p.deleted_at), q)],
    ['A5', 'GET', /^\/products\/([^/]+)\/readiness$/, () => ({ body: { ready: true, missing: [] } })],
    ['A4', 'GET', /^\/products\/([^/]+)$/, ([id]) => byId(fake.products, id)],
    ['A6', 'GET', /^\/stock$/, (_, q) => { const r = list(fake.products, q); r.body.data = r.body.data.flatMap((p) => [{ id: null, stock: p.stock }, ...p.variants].map((v) => ({ product_id: p.id, variant_id: v.id, stock: v.stock, updated_at: p.updated_at }))); r.body.total = undefined; return r; }],
    ['A7', 'GET', /^\/categories\/ondc-map$/, () => ({ body: { data: [{ category_id: 1, path: 'Food', ondc_domain: 'RET10', ondc_category: 'Foodgrains' }] } })],
    ['B1', 'POST', /^\/quote$/, (_, __, b) => {
      if (b.items.some((i) => !product(i.product_id))) return fail(404, 'NOT_FOUND');
      const items = b.items.map((i) => { const p = product(i.product_id); return { product_id: p.id, variant_id: i.variant_id ?? null, available_qty: Math.min(p.stock, i.qty), unit_price: p.price, mrp: p.mrp, tax_rate: 5, tax_amount: 0 }; });
      const total = items.reduce((sum, i) => sum + i.unit_price * i.available_qty, 0) + 40;
      return { body: { items, delivery_charge: 40, packing_charge: 0, delivery_tax: 0, convenience_fee: 0, serviceable: true, eta_minutes: 2880, total, quote_id: crypto.randomUUID(), valid_until: Math.floor(Date.now() / 1000) + 900 } };
    }],
    ['B2', 'POST', /^\/orders$/, (_, __, b) => {
      let order = fake.orders.get(b.ondc_order_id);
      if (!order) {
        if (b.items.some((i) => (product(i.product_id)?.stock ?? 0) < i.qty)) return { body: { status: 'rejected', reject_reason: 'OUT_OF_STOCK' } };
        b.items.forEach((i) => { product(i.product_id).stock -= i.qty; });
        order = { cottkart_order_id: String(1000 + fake.orders.size), order_number: `CK-${1000 + fake.orders.size}`, status: 'on_hold', hold_expires_at: Math.floor(Date.now() / 1000) + 1800, request: b };
        fake.orders.set(b.ondc_order_id, order);
      }
      const { request, ...answer } = order;
      return { body: answer };
    }],
    ['B2a', 'POST', /^\/orders\/([^/]+)\/release$/, ([id]) => withOrder(id, (o) => { if (o.status === 'on_hold') o.status = 'confirmed'; return { status: o.status }; })],
    ['B4', 'GET', /^\/orders\/([^/]+)\/tracking$/, ([id]) => withOrder(id, (o) => ({ tracking_url: `https://track.example/${id}`, status: o.status, updated_at: Math.floor(Date.now() / 1000) }))],
    ['B5', 'POST', /^\/orders\/([^/]+)\/cancel$/, ([id], _, b) => withOrder(id, (o) => {
      if (!['on_hold', 'confirmed', 'ready_to_ship', 'cancelled'].includes(o.status)) return { accepted: false, refund_amount: 0, reason: 'ALREADY_SHIPPED' };
      if (!b.items) o.status = 'cancelled';
      return { accepted: true, refund_amount: o.request.quote_total };
    })],
    ['B6', 'POST', /^\/orders\/([^/]+)\/returns$/, ([id], _, b) => withOrder(id, () => ({ return_request_id: `R${id}-${b.ondc_return_id}`, status: 'pending' }))],
    ['B3', 'GET', /^\/orders\/([^/]+)$/, ([id]) => withOrder(id, (o) => ({ status: o.status, shipment: null, items: o.request.items, invoice_url: null, cancel: null, updated_at: Math.floor(Date.now() / 1000) }))],
    ['B8', 'POST', /^\/complaints\/([^/]+)\/messages$/, () => ({ body: { ok: true } })],
    ['B7', 'POST', /^\/complaints$/, (_, __, b) => ({ body: { complaint_id: `C-${b.ondc_issue_id}`, status: 'open' } })],
    ['B9', 'POST', /^\/settlements$/, (_, __, b) => ({ body: { matched: true, cottkart_amount: b.bap_amount, diff: 0, payout_status: 'pending' } })],
  ];

  const answerFor = (req, raw) => {
    const url = new URL(req.url, 'http://x');
    const h = req.headers;
    const expected = sign(secret, `${h['x-timestamp']}.${req.method}.${req.url}.${raw}`);
    if (h['x-api-key'] !== apiKey || !h['x-request-id'] || h['x-signature'] !== expected) return fail(401, 'BAD_SIGNATURE');
    const path = url.pathname.replace(/^\/api\/ondc\/v1/, '');
    for (const [name, method, pattern, handler] of routes) {
      const match = method === req.method && pattern.exec(path);
      if (!match) continue;
      const body = raw ? JSON.parse(raw) : null;
      fake.calls.push({ name, path: req.url, body, requestId: h['x-request-id'] });
      return fake.queued[name]?.shift() || handler(match.slice(1), url.searchParams, body);
    }
    return fail(404, 'NO_SUCH_ROUTE');
  };

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const answer = answerFor(req, raw);
    if (answer.hang) return;
    res.writeHead(answer.status || 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer.body || {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.baseUrl = `http://127.0.0.1:${server.address().port}/api/ondc/v1`;
  fake.close = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });

  // Headers for a call to the fake. The real client (P1-4) must produce the same ones.
  fake.headers = (method, path, raw = '') => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    return { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'X-Request-Id': crypto.randomUUID(), 'X-Timestamp': timestamp, 'X-Signature': sign(secret, `${timestamp}.${method}.${path}.${raw}`) };
  };
  // Signed webhook. `over` replaces event_id (replay), timestamp (expired), signature (forged) or tenantKey.
  fake.sendWebhook = (url, event, data, over = {}) => {
    const event_id = over.event_id || `evt_${crypto.randomUUID()}`;
    const now = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({ event_id, event, occurred_at: now, tenant: 'cottkart', data, entity_updated_at: over.entity_updated_at || now });
    const timestamp = over.timestamp || String(Math.floor(Date.now() / 1000));
    return fetch(url, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-CottKart-Event': event, 'X-CottKart-Event-Id': event_id, 'X-CottKart-Timestamp': timestamp, 'X-CottKart-Signature': over.signature || `sha256=${sign(secret, `${timestamp}.${raw}`)}`, 'X-Tenant-Key': over.tenantKey || tenantKey } });
  };
  return fake;
};

module.exports = { startFakeCottkart, VENDOR, PRODUCT };
