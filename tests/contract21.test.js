const { skip } = require('./helpers/testDb');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { requests, answer, failure, toEvents, minutesOf } = require('../src/services/cottkart/contract21');

// Answers as local CloudKart (contract 2.1) gave them, shortened
const VENDOR = { id: '44', name: 'GlowNest', status: 'open',
  address: { line1: '107 GT Road', line2: null, city: 'Asansol', state: 'West Bengal', state_code: 'WB', pincode: '713303' },
  gps: { lat: '23.6739000', lng: '86.9524000' }, fssai: null, gstin: '19ABCDE1234F1Z5',
  timings: { days: '1,2,3,4,5,6,7', open: '0900', close: '2100', holidays: [] },
  serviceability: { type: 'pan_india', radius_km: null, pincodes: [] }, prep_time: null,
  consumer_care: { name: 'GlowNest', phone: '8537950904', email: 'care@example.com' }, updated_at: '2026-12-23T00:15:51+05:30' };
const PRODUCT = { id: '339', vendor_id: '44', sku: 'GLBC1', name: 'Body Butter 100g', short_desc: 's', long_desc: 'l',
  images: ['https://example.com/a.webp'], category_id: '42', ondc_domain: null, ondc_category: 'Skin Care',
  price: '425.00', mrp: '425.00', price_includes_tax: true, hsn_code: '3304', gst_rate: '18.00', stock: 99, max_order_qty: null,
  net_quantity: '100', net_quantity_unit: 'gram',
  statutory: { manufacturer_name: 'GlowNest', manufacturer_address: 'Asansol', mfg_month: '2026-11', country_of_origin: 'IND' }, food: null,
  policy: { returnable: true, return_window: 'P7D', cancellable: true, cod_available: false, time_to_ship: 'PT24H' },
  variants: [], available: true, updated_at: '2026-12-23T00:16:28+05:30' };
const QUOTE = { items: [{ product_id: '339', variant_id: null, requested: 2, available: 99, unit_price: '425.00', line_total: '850.00', tax: '129.66' }],
  delivery_charge: '80.00', packing_charge: '0.00', discount: '0.00', total: '930.00', serviceable: true, time_to_ship: 'PT24H', tat: 'P5D', cod_available: false };

test('ISO durations become minutes', () => {
  assert.deepEqual(['PT24H', 'P5D', 'PT30M', 'P1DT2H', null, 'soon'].map(minutesOf), [1440, 7200, 30, 1560, null, null]);
});

test('a 2.1 vendor and product become ours', () => {
  const v = answer('A2', { success: true, data: VENDOR });
  assert.equal(v.store_name, 'GlowNest');
  assert.deepEqual(v.gps, { lat: 23.6739, lng: 86.9524 });
  assert.equal(v.status, 'active');
  assert.deepEqual(v.store_hours[0], { day: 1, open: '09:00', close: '21:00' });
  assert.equal(v.store_hours.length, 7);
  assert.equal(v.support.phone, '8537950904');
  assert.equal(v.prep_time_minutes, 0);
  assert.equal(answer('A2', { data: { ...VENDOR, status: 'disabled', serviceability: { type: 'pincodes', pincodes: ['600001'] } } }).serviceability.type, 'pincode');

  const p = answer('A4', { success: true, data: PRODUCT });
  assert.deepEqual([p.price, p.mrp, p.gst_rate, p.stock], [425, 425, 18, 99]);
  assert.deepEqual(p.net_quantity, { value: '100', unit: 'gram' });
  assert.deepEqual([p.is_returnable, p.return_window_days, p.time_to_ship_minutes, p.cod_available], [true, 7, 1440, false]);
  assert.equal(p.food.country_of_origin, 'IND');
  assert.deepEqual([p.status, p.approval_status], ['active', 'approved']);
  assert.equal(answer('A4', { data: { ...PRODUCT, available: false } }).status, 'paused');
});

test('lists: paging names change, and /stock without paging is one page', () => {
  const [r] = requests('A3', { query: { page: 2, per_page: 200, updated_since: 1798000000, include_deleted: 1 } });
  assert.deepEqual([r.path, r.query.page, r.query.limit, r.query.updated_since, r.query.include_deleted], ['/products', 2, 200, '2026-12-23T04:26:40.000Z', undefined]);
  assert.equal(answer('A1', { data: [VENDOR], total: 1 }).data[0].store_name, 'GlowNest');
  assert.equal(answer('A6', { data: [{ product_id: '339', variant_id: null, stock: 99 }, { product_id: '340', variant_id: null, stock: 1 }] }).total, 2);
  assert.deepEqual(answer('A7', { data: [{ category_id: '1', name: 'Rice', ondc_domain: 'ONDC:RET10', ondc_category: 'Foodgrains' }] }).data[0],
    { category_id: '1', path: 'Rice', ondc_domain: 'RET10', ondc_category: 'Foodgrains' });
});

test('quote: request and answer', () => {
  const [r] = requests('B1', { body: { vendor_id: '44', items: [{ product_id: '339', variant_id: null, qty: 2 }],
    delivery: { pincode: '713303', gps: '23.67,86.95' }, payment_type: 'prepaid' } });
  assert.deepEqual(r.body, { vendor_id: '44', items: [{ product_id: '339', variant_id: null, qty: 2 }], delivery: { pincode: '713303', gps: '23.67,86.95' }, payment_type: 'ON-ORDER' });
  const a = answer('B1', { data: QUOTE });
  assert.deepEqual([a.serviceable, a.eta_minutes, a.total, a.delivery_charge, a.items[0].available_qty, a.items[0].unit_price], [true, 7200, 930, 80, 99, 425]);
  assert.ok(a.valid_until > Date.now() / 1000);
  assert.throws(() => answer('B1', { data: { ...QUOTE, discount: '10.00' } }), /discount/);
  assert.deepEqual(failure('B1', { status: 409, code: 'NOT_SERVICEABLE' }), { serviceable: false });
  assert.equal(failure('B1', { status: 409, code: 'OUT_OF_STOCK' }), null);
});

test('order: hold, release, status, cancel, return', () => {
  const [r] = requests('B2', { body: {
    ondc_order_id: 'O-1', ondc_transaction_id: 'T-1', bap_id: 'bap.example', vendor_id: '44', items: [{ product_id: '339', variant_id: null, qty: 2 }],
    quote_total: 930, billing: { name: 'Asha', phone: '9000000000', email: 'a@example.com', address: { name: 'Asha', building: '12 Main St', locality: 'Burnpur', city: 'Asansol', state: 'West Bengal', area_code: '713303' } },
    shipping: { name: 'Asha', phone: '9000000000', address: { building: '12 Main St', locality: 'Burnpur', city: 'Asansol', state: 'West Bengal', area_code: '713303' }, gps: '23.67,86.95' },
    payment: { type: 'prepaid', status: 'PAID', collected_by: 'BAP', bap_txn_id: 'TX1' }, fees: { finder_fee_pct: 3, finder_fee_amount: 27.9 },
  } });
  assert.deepEqual(r.body.ondc, { order_id: 'O-1', transaction_id: 'T-1', bap_id: 'bap.example' });
  assert.deepEqual(r.body.billing.address, { line1: 'Asha, 12 Main St', line2: 'Burnpur', city: 'Asansol', state: 'West Bengal', pincode: '713303' });
  assert.equal(r.body.delivery.gps, '23.67,86.95');
  assert.deepEqual(r.body.payment, { type: 'ON-ORDER', status: 'PAID', collected_by: 'BAP', transaction_ref: 'TX1', finder_fee_type: 'percent', finder_fee: '3' });
  assert.equal(r.body.quote_total, '930.00');
  assert.deepEqual(answer('B2', { data: { ondc_order_id: 'O-1', state: 'Created' } }), { status: 'on_hold', cottkart_order_id: 'O-1', hold_expires_at: null });
  assert.equal(answer('B2', { data: { ondc_order_id: 'O-1', state: 'Created', hold_expires_at: '2026-12-23T09:10:08+05:30' } }).hold_expires_at, '2026-12-23T09:10:08+05:30');
  assert.deepEqual(failure('B2', { status: 409, code: 'PRICE_CHANGED' }), { status: 'rejected', reject_reason: 'PRICE_CHANGED' });

  const view = (state, fState, extra = {}) => ({ data: { ondc_order_id: 'O-1', state, fulfillment: { state: fState, awb: null, tracking_url: null }, cancellation: null, invoice_url: null, ...extra } });
  assert.equal(answer('B2a', view('Accepted', 'Pending')).status, 'Pending');
  assert.equal(answer('B3', view('In-progress', 'Packed')).status, 'Packed');
  assert.equal(answer('B3', view('Cancelled', 'Cancelled', { cancellation: { reason_code: '002', cancelled_by: 'seller' } })).cancel.by, 'vendor');
  assert.equal(answer('B3', view('Cancelled', 'RTO-Initiated')).status, 'RTO-Initiated');
  assert.equal(answer('B4', { data: { fulfillment: { tracking_url: 'https://t.example/1' } } }).tracking_url, 'https://t.example/1');

  const [full] = requests('B5', { params: { id: 'O-1' }, body: { ondc_cancel_reason_code: '001', requested_by: 'buyer' } });
  assert.deepEqual(full.body, { reason_code: '001', cancelled_by: 'buyer' });
  const [part] = requests('B5', { params: { id: 'O-1' }, body: { ondc_cancel_reason_code: '001', requested_by: 'buyer', ondc_cancel_id: 'C1', items: [{ product_id: '339', variant_id: null, qty: 1 }] } });
  assert.deepEqual([part.body.request_id, part.body.items.length], ['C1', 1]);
  assert.deepEqual(failure('B5', { status: 409, code: 'CANCEL_NOT_ALLOWED', message: 'packed' }), { accepted: false, reason: 'packed' });

  const [ret] = requests('B6', { params: { id: 'O-1' }, body: { ondc_return_id: 'R1', items: [{ product_id: '339', variant_id: null, qty: 1, reason_code: '001', images: ['https://i.example/1.jpg'] }] } });
  assert.deepEqual(ret.body, { request_id: 'R1', reason_code: '001', items: [{ product_id: '339', variant_id: null, qty: 1 }], images: ['https://i.example/1.jpg'] });
  assert.equal(answer('B6', { data: { return_ids: [7] } }).return_request_id, 7);
});

test('complaints and settlements', () => {
  const first = { ondc_issue_id: 'I-1', ondc_order_id: 'O-1', category: 'ITEM', description: 'broken', images: [] };
  assert.deepEqual(answer('B7', { data: { complaint_id: 5 } }, { body: first }), { complaint_id: 'I-1' });
  const said = requests('B8', { params: { id: 'I-1' }, body: { action: 'INFO_PROVIDED', ondc_action_id: 'A1', message: 'photo', images: [] } });
  assert.deepEqual(said.map(r => r.path), ['/complaints/:id/messages']);
  assert.deepEqual(said[0].body, { message_id: 'A1', text: 'photo', images: [] });
  const closed = requests('B8', { params: { id: 'I-1' }, body: { action: 'CLOSED', ondc_action_id: 'A2', message: 'CLOSED', images: [], complaint: first } });
  assert.deepEqual(closed.map(r => [r.path, r.body.status]), [['/complaints', 'CLOSED'], ['/complaints/:id/messages', undefined]]);
  assert.throws(() => requests('B8', { body: { action: 'ESCALATED' } }), /first complaint/);

  const [s] = requests('B9', { body: { ondc_order_id: 'O-1', bap_amount: 533.5, finder_fee: 16.5, settlement_ref: 'UTR9', settlement_date: 1798000000 } });
  assert.deepEqual(s.body, { ondc_order_id: 'O-1', amount: '533.50', finder_fee: '16.50', utr: 'UTR9', settled_at: '2026-12-23T04:26:40.000Z' });
  assert.deepEqual(answer('B9', { data: { settlement_id: 3 } }, { body: { bap_amount: 533.5 } }), { matched: true, cottkart_amount: 533.5, settlement_id: 3 });
  const reviewed = d => answer('B9', { data: { settlement_id: 3, settled_amount: '533.50', ...d } }, { body: { bap_amount: 533.5 } });
  assert.deepEqual(reviewed({ expected_amount: '550.00', matched: false }), { matched: false, cottkart_amount: 550, settlement_id: 3 });
  assert.deepEqual(reviewed({ expected_amount: '533.50', matched: true }), { matched: true, cottkart_amount: 533.5, settlement_id: 3 });
});

test('webhooks become ours', () => {
  const [cut] = toEvents({ event: 'order.items_cancelled', event_id: 'ondc.part_cancel:9:ab', occurred_at: 'x', data: {
    ondc_order_id: 'O-1', request_id: 'C1', reason_code: '002', cancelled_by: 'buyer', cancelled_at: 'x', items: [{ product_id: '339', variant_id: null, qty: 1 }] } });
  assert.deepEqual([cut.event, cut.data.ondc_cancel_id, cut.data.reason, cut.data.cancelled_by, cut.data.items], ['order.cancelled', 'C1', '002', 'buyer', [{ product_id: '339', variant_id: null, qty: 1 }]]);
  const [bySeller] = toEvents({ event: 'order.items_cancelled', event_id: 'e', data: { ondc_order_id: 'O-1', request_id: null, cancelled_by: 'seller', items: [] } });
  assert.equal(bySeller.data.ondc_cancel_id, undefined);
  const [failed] = toEvents({ event: 'order.status_changed', event_id: 'e2', data: { ondc_order_id: 'O-1', state: 'In-progress', fulfillment_state: 'Delivery-failed' } });
  assert.equal(failed.data.status, 'Delivery-failed');
  const env = (event, data) => ({ event, event_id: `ondc.${event}`, occurred_at: '2026-12-23T10:00:00+05:30', version: '2', client: 'cottkart', data });
  const names = list => list.map(e => [e.event, e.event_id]);

  let out = toEvents(env('order.status_changed', { ondc_order_id: 'O-1', state: 'In-progress', fulfillment_state: 'Packed', invoice_url: 'https://c.example/inv' }));
  assert.deepEqual(names(out), [['order.status_changed', 'ondc.order.status_changed'], ['invoice.ready', 'ondc.order.status_changed:invoice']]);
  assert.deepEqual(out[0].data, { ondc_order_id: 'O-1', cottkart_order_id: 'O-1', status: 'Packed' });
  out = toEvents(env('order.status_changed', { ondc_order_id: 'O-1', state: 'Created', fulfillment_state: 'Pending', invoice_url: null }));
  assert.equal(out[0].data.status, 'on_hold');
  out = toEvents(env('order.status_changed', { ondc_order_id: 'O-1', state: 'Cancelled', fulfillment_state: 'Cancelled', invoice_url: null, cancelled_by: 'seller', reason_code: '002' }));
  assert.deepEqual([out[0].event, out[0].data.reason, out[0].data.cancelled_by], ['order.cancelled', '002', 'seller']);
  out = toEvents(env('order.status_changed', { ondc_order_id: 'O-1', state: 'Cancelled', fulfillment_state: 'RTO-Initiated', invoice_url: null }));
  assert.deepEqual([out[0].event, out[0].data.status], ['order.status_changed', 'RTO-Initiated']);

  out = toEvents(env('shipment.event', { ondc_order_id: 'O-1', status: 'Order-picked-up', courier: 'X', awb: 'AWB1', tracking_url: 'https://t.example/1', at: null }));
  assert.deepEqual(out[0].data, { ondc_order_id: 'O-1', cottkart_order_id: 'O-1', status: 'Order-picked-up', awb: 'AWB1', tracking_url: 'https://t.example/1' });

  out = toEvents(env('return.status_changed', { ondc_order_id: 'O-1', return_id: 7, status: 'Refunded', refund_amount: '425.00' }));
  assert.deepEqual(names(out).map(n => n[0]), ['return.status_changed', 'refund.processed']);
  assert.deepEqual([out[0].data.status, out[0].data.return_request_id, out[0].data.refund_amount, out[1].data.amount], ['refund_processed', 7, 425, 425]);
  assert.equal(toEvents(env('return.status_changed', { ondc_order_id: 'O-1', return_id: 7, status: 'Approved', refund_amount: null }))[0].data.status, 'vendor_approved');

  out = toEvents(env('complaint.updated', { complaint_id: 5, ondc_issue_id: 'I-1', ondc_order_id: 'O-1', status: 'RESOLVED',
    resolution: { action: 'REFUND', short_desc: 'Refund agreed', long_desc: null, refund_amount: '250.00' } }));
  assert.deepEqual(out[0].data, { complaint_id: 'I-1', ondc_issue_id: 'I-1', status: 'resolved', message: 'Refund agreed', resolution: { code: 'REFUND', amount: 250 } });

  out = toEvents(env('settlement.paid', { ondc_order_id: 'O-1', vendor_id: '44', payout_amount: '850.00', paid_at: '2026-12-23T10:00:00+05:30' }));
  assert.deepEqual(out[0].data, { payout_id: 'ondc.settlement.paid', orders: [{ ondc_order_id: 'O-1', amount: 850 }], utr: null, paid_at: '2026-12-23T10:00:00+05:30' });

  assert.deepEqual(toEvents(env('stock.changed', { product_id: '339', variant_id: null, vendor_id: '44', stock: 98 }))[0].data.stock, 98);
});

// ─── through the client and the webhook receiver ────────────────────────────

let h, ck, server, seen = [];
before(async () => {
  if (skip) return;
  h = require('./helpers/ondcApp');
  await h.seed();
  // A 2.1 CottKart that answers every call with an order view
  ck = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body: raw && JSON.parse(raw) });
      if (req.url.endsWith('/cancel')) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: { code: 'CANCEL_NOT_ALLOWED', message: 'Order is packed', details: null } }));
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { ondc_order_id: 'O-1', order_id: 20, state: 'Created', fulfillment: { state: 'Pending' } } }));
    });
  }).listen(0);
  await h.linkCottkart({ baseUrl: `http://127.0.0.1:${ck.address().port}/api/ondc/v1`, apiKey: 'key', secret: 'secret', contract: '2.1' });
  server = require('../server').listen(0);
});
after(async () => { if (skip) return; ck.close(); server.close(); await h.pool.end(); });

test('the client speaks 2.1 for a 2.1 tenant', { skip }, async () => {
  const client = await require('../src/services/cottkart/client').cottkartClient(1);
  assert.equal(client.contract, '2.1');
  const held = await client.call('B2', { body: { ondc_order_id: 'O-1', ondc_transaction_id: 'T-1', bap_id: 'b', vendor_id: '44', items: [], quote_total: 1, payment: { type: 'prepaid' } } });
  assert.deepEqual(held, { status: 'on_hold', cottkart_order_id: 'O-1', hold_expires_at: null });
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].body.ondc.order_id], ['POST', '/api/ondc/v1/orders', 'O-1']);
  assert.deepEqual(await client.call('B5', { params: { id: 'O-1' }, body: { ondc_cancel_reason_code: '001', requested_by: 'buyer' } }), { accepted: false, reason: 'CottKart B5: CANCEL_NOT_ALLOWED Order is packed' });
  assert.equal(seen[1].url, '/api/ondc/v1/orders/O-1/cancel');
});

test('a 2.1 webhook is found by X-Client-Code and stored as our events', { skip }, async () => {
  await h.pool.query('DELETE FROM cottkart_events');
  const raw = JSON.stringify({ event: 'order.status_changed', event_id: 'ondc.order:O-1:In-progress:Packed', occurred_at: new Date().toISOString(), version: '2', client: 't',
    data: { ondc_order_id: 'O-1', state: 'In-progress', fulfillment_state: 'Packed', invoice_url: 'https://c.example/inv' } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const post = () => fetch(`http://127.0.0.1:${server.address().port}/webhooks/cottkart`, { method: 'POST', body: raw, headers: {
    'Content-Type': 'application/json', 'X-Client-Code': 't', 'X-CottKart-Timestamp': timestamp,
    'X-CottKart-Signature': 'sha256=' + crypto.createHmac('sha256', 'secret').update(`${timestamp}.${raw}`).digest('hex') } });
  assert.deepEqual(await (await post()).json(), { received: true });
  const [rows] = await h.pool.query('SELECT event, event_id, entity_type, entity_id, payload FROM cottkart_events ORDER BY id');
  assert.deepEqual(rows.map(r => [r.event, r.entity_type, r.entity_id]), [['order.status_changed', 'order', 'O-1'], ['invoice.ready', 'order', 'O-1']]);
  assert.equal(rows[0].payload.data.status, 'Packed');
  assert.deepEqual(await (await post()).json(), { duplicate: true });
});
