const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const d = require('./helpers/liveCatalogData');
const app0 = require('../server');

let app, server;
before(async () => {
  if (skip) return;
  await h.seed();
  server = app0.listen(0, '127.0.0.1');
});
after(() => { server?.close(); return h.pool.end(); });
beforeEach(async () => {
  if (skip) return;
  await d.clear();
  h.reset();
  app = h.startApp();
});

const ctx = (over = {}) => h.context({ city: 'std:0484', ...over });
const search = (over, message = { intent: {} }) => h.call(app.handleSearch, message, ctx(over));
const providers = () => h.sent.map(m => m.message.catalog['bpp/providers'][0]);
const tagsOf = (provider, code) => provider.tags.filter(t => t.code === code).map(t => Object.fromEntries(t.list.map(x => [x.code, x.value])));

// Every value the certification catalog makes up (G5)
const MADE_UP = ['12345678901234', '9999999999', 'support@store.in', 'Snacks, Dry Fruits', '13.0827', 'Chennai', 'Tamil Nadu', '600001', 'Main Road',
  'placeholder.png', 'ondc.cottkart.com', 'Natural ingredients', 'Energy(KCal) - 100', 'PT4H', '"0900"', '"2100"', '2026-01-26', '2024-01-01', '2027-12-31',
  '-GCR', '"V1"', 'PT45M', '"P7D"', '"None"', '"circle"', 'month_year'];

test('a live catalog carries the stored values and no made-up one', { skip }, async () => {
  await d.addProduct(await d.addVendor());
  assert.equal((await search()).message.ack.status, 'ACK');

  assert.equal(h.sent.length, 1);
  const [message] = h.sent;
  assert.deepEqual([message.context.action, message.context.transaction_id, message.context.message_id], ['on_search', 'txn-1', 'msg-1']);
  assert.equal(message.headers['X-ONDC-Search-Response'], 'full');
  const text = JSON.stringify(message);
  for (const value of MADE_UP) assert.ok(!text.includes(value), `made-up value sent: ${value}`);

  const [p] = providers();
  assert.equal(p.id, '21');
  assert.deepEqual(p.locations[0].address, { locality: 'Edappally', street: '4 Lake View Road', city: 'Kochi', state: 'Kerala', country: 'IND', area_code: '682024' });
  assert.match(p.locations[0].gps, /^10\.0261000,76\.3125000$/);
  const [item] = p.items;
  assert.equal(item.id, 'P10');
  assert.deepEqual(item.descriptor.images, ['https://img.example/rice.webp']);
  assert.deepEqual(item.price, { currency: 'INR', value: '120.00', maximum_value: '140.00' });
  assert.deepEqual(item.quantity.unitized.measure, { unit: 'kilogram', value: '1' });
  assert.equal(item['@ondc/org/contact_details_consumer_care'], 'Green Farm Care,care@greenfarm.example,8044440000');
  assert.equal(item['@ondc/org/statutory_reqs_packaged_commodities'].manufacturer_or_packer_name, 'Kuttanad Mills');
  assert.equal(item['@ondc/org/statutory_reqs_prepackaged_food'].other_FSSAI_license_no, '11323001000777');
  assert.ok(!('parent_item_id' in item) || item.parent_item_id === undefined);
  assert.deepEqual(p.categories, []);
});

test('what is missing leaves the item or the vendor out, even when the validator lets it through', { skip }, async () => {
  const good = await d.addVendor();
  await d.addProduct(good);
  const gaps = { images: null, mrp: null, net_quantity_unit: null, net_quantity_value: null, time_to_ship: null, return_window: null };
  let n = 100;
  for (const [column, value] of Object.entries(gaps)) await d.addProduct(good, { external_product_id: `P${n++}`, [column]: value });
  await d.addProduct(good, { external_product_id: `P${n++}`, category_id: 99, ondc_category: null });

  const vendorGaps = { latitude: null, pincode: null, store_hours: null, serviceability: null, city: null };
  for (const [column, value] of Object.entries(vendorGaps)) {
    const id = await d.addVendor({ external_vendor_id: `${n}`, [column]: value });
    await d.addProduct(id, { external_product_id: `P${n++}` });
  }
  const noPhone = await d.addVendor({ external_vendor_id: `${n}`, support_phone: null, phone: null });
  await d.addProduct(noPhone, { external_product_id: `P${n++}` });

  await search();
  assert.deepEqual(providers().map(p => [p.id, p.items.map(i => i.id)]), [['21', ['P10']]]);
});

test('each variant is an item of its own, in the variant_group of its product', { skip }, async () => {
  const vendor = await d.addVendor();
  const rice = await d.addProduct(vendor);
  await d.addVariant(rice, { external_variant_id: '1', attributes: { weight: '500 g', pack_type: 'Pouch' }, price: 65, mrp: 70 });
  await d.addVariant(rice, { external_variant_id: '2', attributes: { weight: '2kg', pack_type: 'Jar' }, price: 230, mrp: 260, stock: 0, images: ['https://img.example/jar.webp'] });
  await d.addVariant(rice, { external_variant_id: '3', attributes: { weight: 'big' } });
  await d.addVariant(rice, { external_variant_id: '4', is_active: 0 });
  await d.addProduct(vendor, { external_product_id: 'P11', name: 'Oil' });

  await search();
  const [p] = providers();
  assert.deepEqual(p.items.map(i => [i.id, i.parent_item_id, i.price.value, i.price.maximum_value, i.quantity.unitized.measure, i.quantity.available.count, i.descriptor.images[0]]), [
    ['P10-V1', 'P10', '65.00', '70.00', { unit: 'gram', value: '500' }, '99', 'https://img.example/rice.webp'],
    ['P10-V2', 'P10', '230.00', '260.00', { unit: 'kilogram', value: '2' }, '0', 'https://img.example/jar.webp'],
    ['P11', undefined, '120.00', '140.00', { unit: 'kilogram', value: '1' }, '99', 'https://img.example/rice.webp'],
  ]);
  assert.deepEqual(p.items[0].tags.at(-1), { code: 'attribute', list: [{ code: 'pack_type', value: 'Pouch' }] });
  assert.deepEqual(p.categories.map(c => c.id), ['P10']);
  assert.deepEqual(p.categories[0].tags[0].list, [{ code: 'type', value: 'variant_group' }]);
  assert.deepEqual(p.categories[0].tags.slice(1).map(t => t.list[0].value), ['item.quantity.unitized.measure', 'item.tags.attribute.pack_type']);
});

test('a store switched off for ONDC sends no catalog to live buyer apps', { skip }, async () => {
  await d.addProduct(await d.addVendor({ external_vendor_id: '21' }), { external_product_id: 'P21' });
  await h.pool.query('UPDATE tenants SET ondc_live = 0 WHERE id = 1');
  try {
    await search();
    assert.equal(h.sent.length, 0);
  } finally {
    await h.pool.query('UPDATE tenants SET ondc_live = 1 WHERE id = 1');
  }
  await search();
  assert.equal(h.sent.length, 1);
});

test('one on_search per vendor, every item in it, each logged as a transaction', { skip }, async () => {
  for (const id of ['21', '22', '23']) {
    const vendor = await d.addVendor({ external_vendor_id: id });
    if (id === '23') await Promise.all(Array.from({ length: 130 }, (_, i) => d.addProduct(vendor, { external_product_id: `P${300 + i}` })));
    else await d.addProduct(vendor, { external_product_id: `P${id}` });
  }
  // A local shop in another city stays out; one that delivers all over India answers every city
  const elsewhere = await d.addVendor({ external_vendor_id: '24', std_city_code: 'std:080', serviceability: { type: 'radius', radius_km: 10 } });
  await d.addProduct(elsewhere, { external_product_id: 'P24' });
  const panIndia = await d.addVendor({ external_vendor_id: '25', std_city_code: 'std:080' });
  await d.addProduct(panIndia, { external_product_id: 'P25' });

  await search();
  assert.deepEqual(h.sent.map(m => m.message.catalog['bpp/providers'].length), [1, 1, 1, 1]);
  assert.deepEqual(providers().map(p => [p.id, p.items.length]), [['21', 1], ['22', 1], ['23', 130], ['25', 1]]);
  assert.deepEqual([...new Set(h.sent.map(m => m.context.message_id))], ['msg-1']);
  const [rows] = await h.pool.query("SELECT status FROM ondc_transactions WHERE action = 'on_search' AND direction = 'outbound'");
  assert.deepEqual(rows.map(r => r.status), ['success', 'success', 'success', 'success']);

  h.reset();
  await search({ city: '*' });
  assert.equal(h.sent.length, 5);
});

test('excluded, unchecked, deleted or inactive rows never ship, nor what fails the check now', { skip }, async () => {
  const vendor = await d.addVendor();
  await d.addProduct(vendor);
  const bad = [{ validation_status: 'excluded' }, { validation_status: null }, { is_active: 0 }, { deleted_at: '2026-01-01 00:00:00' }, { name: 'Stale' }];
  for (const [i, over] of bad.entries()) await d.addProduct(vendor, { external_product_id: `P${50 + i}`, ...over });
  const badVendors = [{ status: 'suspended' }, { validation_status: 'excluded' }, { validation_status: null }, { business_name: 'Expired Shop' }];
  for (const [i, over] of badVendors.entries()) {
    await d.addProduct(await d.addVendor({ external_vendor_id: `${60 + i}`, ...over }), { external_product_id: `P${60 + i}` });
  }
  d.refuse.add('Stale').add('Expired Shop');

  await search();
  assert.deepEqual(providers().map(p => [p.id, p.items.map(i => i.id)]), [['21', ['P10']]]);
});

test('hours, holidays and delivery area come from the vendor, one serviceability tag per category', { skip }, async () => {
  await d.insert('category_map', { tenant_id: 1, cottkart_category_id: '99', path: 'Food > Masala', ondc_domain: 'RET10', ondc_category: 'Masala & Seasoning' });
  const hours = [...[1, 2, 3, 4, 5].map(day => ({ day, open: '08:00', close: '20:30' })), { day: 6, open: '10:00', close: '14:00' }];
  const vendor = await d.addVendor({ store_hours: hours, holidays: ['2020-01-26', '2099-12-25'], serviceability: { type: 'radius', radius_km: 7, pincodes: [] } });
  await d.addProduct(vendor);
  await d.addProduct(vendor, { external_product_id: 'P11' });
  await d.addProduct(vendor, { external_product_id: 'P12', category_id: 99, ondc_category: 'Masala & Seasoning' });
  const pins = await d.addVendor({ external_vendor_id: '22', serviceability: { type: 'pincode', radius_km: null, pincodes: ['682024', '682030'] } });
  await d.addProduct(pins, { external_product_id: 'P22' });

  await search();
  const [p, q] = providers();
  assert.deepEqual(p.locations[0].time.days, '1,2,3,4,5,6');
  assert.deepEqual(p.locations[0].time.schedule, { holidays: ['2099-12-25'] });
  assert.deepEqual(p.locations[0].time.range, { start: '0800', end: '2030' });
  assert.deepEqual(p.locations[0].circle.radius, { unit: 'km', value: '7' });
  assert.deepEqual(tagsOf(p, 'timing').filter(t => t.type === 'Order').map(t => [t.day_from, t.day_to, t.time_from, t.time_to]),
    [['1', '5', '0800', '2030'], ['6', '6', '1000', '1400']]);
  assert.deepEqual(tagsOf(p, 'serviceability').map(t => [t.category, t.type, t.val, t.unit]),
    [['Foodgrains', '10', '7', 'km'], ['Masala & Seasoning', '10', '7', 'km']]);
  assert.deepEqual(tagsOf(q, 'serviceability').map(t => [t.type, t.val, t.unit]), [['11', '682024,682030', 'pincode']]);
  assert.equal(q.locations[0].circle, undefined);

  await h.pool.query(`UPDATE vendors SET serviceability = '{"type":"pan_india"}' WHERE external_vendor_id = '22'`);
  h.reset();
  await search();
  assert.deepEqual(tagsOf(providers()[1], 'serviceability').map(t => [t.type, t.val, t.unit]), [['12', 'IND', 'country']]);
});

test('certification still gets the approved catalog, and the registry crawler leaves no rows', { skip }, async () => {
  await d.addProduct(await d.addVendor());
  await search({ bap_id: 'workbench.ondc.tech' });
  assert.ok(providers()[0].items.some(i => i.id === 'P10-GCR'));
  h.reset();
  await search({ bap_id: 'prod.gcr.ondc.org' });
  assert.equal(h.sent.length, 1);
  const [[{ n }]] = await h.pool.query("SELECT COUNT(*) AS n FROM ondc_transactions WHERE action = 'on_search'");
  assert.equal(n, 0);
});

test('a rejection is stored on the item of the right tenant and is not a product change', { skip }, async () => {
  const vendor = await d.addVendor();
  await d.addProduct(vendor, { updated_at: '2026-01-01 00:00:00' });
  await d.addProduct(vendor, { external_product_id: 'P11' });
  await h.pool.query("INSERT IGNORE INTO tenants (id, name, slug, status) VALUES (2, 'Other', 'other', 'active')");
  await d.addProduct(null, { tenant_id: 2 });
  const errors = [{ code: '91001', path: "message.catalog.bpp/providers[?(@.id=='21')].items[?(@.id=='P10-V1')].price", message: 'price above MRP' }];
  const post = over => fetch(`http://127.0.0.1:${server.address().port}/catalog_rejection`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ context: h.context({ action: 'catalog_rejection', ...over }), errors }) }).then(r => r.json());

  assert.equal((await post({ bap_id: 'workbench.ondc.tech' })).message.ack.status, 'ACK');
  const stored = async () => (await h.pool.query('SELECT tenant_id, external_product_id AS id, rejection_reason AS reason, updated_at FROM products ORDER BY tenant_id, id'))[0];
  assert.deepEqual((await stored()).map(r => r.reason), [null, null, null]);

  assert.equal((await post()).message.ack.status, 'ACK');
  const rows = await stored();
  assert.deepEqual(rows.map(r => [r.tenant_id, r.id, r.reason?.errors ?? null]), [[1, 'P10', errors], [1, 'P11', null], [2, 'P10', null]]);
  assert.equal(rows[0].updated_at.getFullYear(), 2026);
  assert.equal(rows[0].updated_at.getMonth(), 0);
});
