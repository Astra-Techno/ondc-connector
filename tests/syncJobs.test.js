// Vendor, product and stock sync, and the W1-W4 webhooks, against the fake CottKart and the test database.
const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startFakeCottkart, VENDOR, PRODUCT } = require('./fixtures/fakeCottkart');
const { runVendorSync } = require('../src/jobs/vendorSync.job');
const { runCatalogSync } = require('../src/jobs/catalogSync.job');
const { runInventorySync } = require('../src/jobs/inventorySync.job');
const { handlerFor } = require('../src/services/cottkart/events');
require('../src/services/cottkart/handlers/catalog');

const T0 = VENDOR.updated_at;
const NOW = Math.floor(Date.now() / 1000);
let fake;
const q = async (sql, params) => (await h.pool.query(sql, params))[0];
const product = async (id = 'P10') => (await q('SELECT * FROM products WHERE external_product_id = ?', [id]))[0];
const vendor = async (id = '1') => (await q('SELECT * FROM vendors WHERE external_vendor_id = ?', [id]))[0];
const variant = async id => (await q('SELECT * FROM product_variants WHERE external_variant_id = ?', [id]))[0];
const logs = type => q('SELECT * FROM sync_logs WHERE sync_type = ? ORDER BY id', [type]);
const calls = name => fake.calls.filter(c => c.name === name);
const event = (name, data, at = NOW) => handlerFor(name)(data, { tenantId: 1, event_id: 'e', event: name, occurred_at: at, entity_updated_at: at });
// products.updated_at has whole seconds, so put it in the past to see whether something moves it
const OLD = new Date('2026-01-01T00:00:00');
const age = () => q('UPDATE products SET updated_at = ?', [OLD]);
const bumped = async id => (await product(id)).updated_at > OLD;
const syncAll = async options => { await runVendorSync(options); await runCatalogSync(options); };
const many = (n, over = {}) => Array.from({ length: n }, (_, i) => ({ ...structuredClone(PRODUCT), id: 100 + i, ...over }));
const V = (id, over = {}) => ({ id, sku: `S${id}`, attributes: { weight: `${id}g` }, price: 100, mrp: 120, stock: 4, weight_grams: id, images: [], ...over });

before(async () => { if (!skip) await h.seed(); });
beforeEach(async () => {
  if (skip) return;
  await q('DELETE FROM products'); await q('DELETE FROM vendors'); await q('DELETE FROM category_map'); await q('DELETE FROM sync_logs');
  // The certification shop. It never came from CottKart and must survive everything below.
  await q("INSERT INTO vendors (id, tenant_id, external_vendor_id, business_name, status) VALUES (50, 1, 'V001', 'Test Vendor', 'active')");
  await q("INSERT INTO products (tenant_id, vendor_id, external_product_id, name, price, stock, is_active) VALUES (1, 50, 'P001', 'Organic Honey', 299, 50, 1), (1, 50, 'P002', 'Cashew Nuts', 450, 30, 1)");
  fake = await startFakeCottkart();
  await h.linkCottkart(fake);
});
afterEach(async () => {
  if (skip) return;
  await fake.close();
  for (const id of ['P001', 'P002']) assert.equal((await product(id)).is_active, 1, `${id} must survive`);
  assert.equal((await vendor('V001')).status, 'active');
});
after(() => h.pool.end());

test('a ready vendor and product arrive with all their fields and pass', { skip }, async () => {
  fake.products[0].variants = [V(3, { images: ['https://img.example/3.webp'] })];
  await syncAll();
  const v = await vendor(), p = await product(), x = await variant('3');
  assert.deepEqual([v.validation_status, v.validation_errors, p.validation_status, p.validation_errors], ['ok', null, 'ok', null]);
  assert.deepEqual([v.business_name, v.latitude, v.gps, v.pincode, v.std_city_code, v.fssai_number, v.support_phone, v.prep_time_minutes, v.store_hours.length],
    ['Test Store', '13.0418000', '13.0418,80.2341', '600017', 'std:044', '10020042000001', '9000000002', 60, 6]);
  assert.equal(v.fssai_valid_to.getFullYear(), 2099);
  assert.deepEqual([p.vendor_id, p.name, p.brand, p.hsn_code, p.gst_rate, p.price, p.mrp, p.stock, p.net_quantity_value, p.net_quantity_unit, p.is_veg, p.ondc_category],
    [v.id, 'Honey', 'Test Brand', '0409', '5.00', '250.00', '299.00', 5, '500.000', 'gram', 1, 'Foodgrains']);
  assert.deepEqual([p.images, p.food, p.return_window, p.time_to_ship, p.description, p.external_updated_at.getTime()],
    [PRODUCT.images, PRODUCT.food, 'P7D', 'PT1440M', PRODUCT.long_desc, T0 * 1000]);
  assert.deepEqual([x.product_id, x.sku, x.attributes, x.price, x.stock, x.weight_grams, x.images], [p.id, 'S3', { weight: '3g' }, '100.00', 4, 3, ['https://img.example/3.webp']]);
});

test('what is not ready is stored with the reasons', { skip }, async () => {
  fake.vendors.push({ ...structuredClone(VENDOR), id: 2, gps: null });
  fake.products.push({ ...structuredClone(PRODUCT), id: 11, hsn_code: null, gst_rate: 0, name: null, price: null }, { ...structuredClone(PRODUCT), id: 12, vendor_id: 2 },
    { ...structuredClone(PRODUCT), id: 13, variants: [V(1), V(2, { price: 500 })] });
  await syncAll();
  assert.deepEqual((await vendor('2')).validation_errors, ['GPS is missing or outside India']);
  assert.deepEqual((await product('P11')).validation_errors, ['name is missing', 'HSN code is not 4 to 8 digits', 'GST rate is missing or no longer in use', 'price is missing']);
  assert.deepEqual((await product('P12')).validation_errors, ['vendor cannot sell on ONDC']);
  // one good variant is enough to sell the product
  assert.deepEqual([(await product('P13')).validation_status, (await product('P13')).validation_errors], ['ok', ['variant 2: MRP is missing or below the price']]);
  const [log] = await logs('catalog');
  assert.deepEqual([log.status, log.records_synced, log.records_failed, log.metadata.excluded], ['success', 4, 0, 2]);
});

test('reads all pages, then only what changed since the last good run started', { skip }, async () => {
  fake.products = many(450);
  await syncAll();
  const [[{ n }]] = await h.pool.query("SELECT COUNT(*) AS n FROM products WHERE validation_status = 'ok'");
  assert.equal(n, 450);
  assert.deepEqual(calls('A3').map(c => new URLSearchParams(c.path.split('?')[1])).map(s => [s.get('page'), s.get('per_page'), s.get('updated_since'), s.get('include_deleted')]),
    [['1', '200', null, null], ['2', '200', null, null], ['3', '200', null, null]]);
  const [first] = await logs('catalog');
  assert.deepEqual([first.tenant_id, first.status, first.records_synced, first.metadata.mode, first.metadata.pages], [1, 'success', 450, 'full', 3]);
  assert.ok(first.completed_at >= first.started_at);

  fake.calls.length = 0;
  await age();
  Object.assign(fake.products[7], { price: 200, updated_at: NOW + 60 });
  await syncAll();
  const search = new URLSearchParams(calls('A3')[0].path.split('?')[1]);
  assert.equal(Number(search.get('updated_since')), first.started_at.getTime() / 1000);
  assert.equal(search.get('include_deleted'), '1');
  assert.equal((await product('P107')).price, '200.00');
  assert.deepEqual([await bumped('P107'), await bumped('P108')], [true, false]);
  const second = (await logs('catalog'))[1];
  assert.deepEqual([second.metadata.mode, second.records_synced, calls('A7').length], ['incremental', 1, 0]);
});

test('a full run over unchanged data moves no updated_at', { skip }, async () => {
  fake.products[0].variants = [V(1), V(2, { price: 500 })];
  await syncAll();
  await age();
  await syncAll({ full: true });
  assert.equal(await bumped('P10'), false);
  // a newer time without a visible change is not a change for buyers either
  fake.products[0].updated_at = NOW;
  await syncAll({ full: true });
  assert.equal((await product()).external_updated_at.getTime(), NOW * 1000);
  assert.equal(await bumped('P10'), false);
});

test('deleted and unapproved products go off sale in an incremental run', { skip }, async () => {
  fake.products = many(3);
  await syncAll();
  await age();
  Object.assign(fake.products[0], { deleted_at: NOW, updated_at: NOW + 60 });
  Object.assign(fake.products[1], { approval_status: 'rejected', updated_at: NOW + 60 });
  await runCatalogSync();
  const rows = await Promise.all(['P100', 'P101', 'P102'].map(product));
  assert.deepEqual(rows.map(p => [p.is_active, Boolean(p.deleted_at)]), [[0, true], [0, false], [1, false]]);
  assert.deepEqual([await bumped('P100'), await bumped('P101'), await bumped('P102')], [true, true, false]);
});

test('a full run takes what CottKart left out off sale, and brings it back later', { skip }, async () => {
  fake.vendors.push({ ...structuredClone(VENDOR), id: 2 });
  fake.products = [...many(2), { ...structuredClone(PRODUCT), id: 20, vendor_id: 2 }];
  await syncAll();
  await age();
  const [gone] = fake.products.splice(1, 1);
  fake.vendors[1].ondc_opt_in = false;
  await syncAll({ full: true });
  assert.deepEqual([(await product('P101')).is_active, await bumped('P101')], [0, true]);
  assert.deepEqual([(await product('P100')).is_active, await bumped('P100')], [1, false]);
  assert.equal((await vendor('2')).status, 'suspended');
  assert.deepEqual([(await product('P20')).validation_errors, await bumped('P20')], [['vendor cannot sell on ONDC'], true]);
  assert.deepEqual([(await logs('catalog'))[1].metadata.deactivated, (await logs('vendor'))[1].metadata.deactivated], [1, 1]);
  fake.products.push(gone);
  fake.vendors[1].ondc_opt_in = true;
  await syncAll({ full: true });
  assert.deepEqual([(await product('P101')).is_active, (await product('P20')).validation_status, (await vendor('2')).status], [1, 'ok', 'active']);
});

test('an empty, cut-off or failed full pull deactivates nothing', { skip }, async () => {
  fake.products = many(3);
  await syncAll();
  const bad = [
    [{ body: { data: [], total: 0 } }, /empty/],
    [{ body: { data: [fake.products[0]], total: 3 } }, /incomplete/], // page 2 is empty below
    [{ status: 400 }, /HTTP_400/],
    [{ body: {} }, /no data list/],
  ];
  for (const [answer, message] of bad) {
    fake.next('A3', answer);
    if (answer.body?.total === 3) fake.next('A3', { body: { data: [], total: 3 } });
    await runCatalogSync({ full: true });
    const log = (await logs('catalog')).at(-1);
    assert.equal(log.status, 'failed');
    assert.match(log.error_message, message);
    assert.equal((await q("SELECT COUNT(*) AS n FROM products WHERE is_active = 1 AND external_updated_at IS NOT NULL"))[0].n, 3);
  }
  // without a total nobody can say whether the list is complete
  fake.next('A3', { body: { data: [fake.products[0]] } });
  fake.next('A3', { body: { data: [] } });
  await runCatalogSync({ full: true });
  assert.match((await logs('catalog')).at(-1).error_message, /no total/);
  assert.equal((await product('P102')).is_active, 1);
  fake.next('A1', { body: { data: [], total: 0 } });
  await runVendorSync({ full: true });
  assert.equal((await vendor()).status, 'active');
});

test('an interrupted run is repeated from the same point', { skip }, async () => {
  await syncAll();
  const [first] = await logs('catalog');
  fake.products = many(250, { updated_at: NOW + 60 });
  fake.next('A3', { body: { data: fake.products.slice(0, 200), total: 250 } });
  fake.next('A3', { status: 400 });
  await runCatalogSync();
  const broken = (await logs('catalog'))[1];
  assert.deepEqual([broken.status, broken.records_synced], ['failed', 200]);
  // a process that died leaves its row pending
  await q("INSERT INTO sync_logs (tenant_id, sync_type, status, metadata) VALUES (1, 'catalog', 'pending', '{\"mode\":\"incremental\"}')");
  await runCatalogSync();
  const all = await logs('catalog');
  assert.deepEqual([all[2].status, all[2].error_message], ['failed', 'interrupted']);
  assert.deepEqual([all[3].status, all[3].metadata.since], ['success', first.started_at.getTime() / 1000]);
  assert.equal((await q("SELECT COUNT(*) AS n FROM products WHERE external_updated_at IS NOT NULL"))[0].n, 251);
});

test('one bad record does not stop the others, and the run counts as failed', { skip }, async () => {
  fake.products = many(3);
  fake.products[1].updated_at = null;
  await syncAll();
  const [log] = await logs('catalog');
  assert.deepEqual([log.status, log.records_synced, log.records_failed], ['failed', 2, 1]);
  fake.products[1].updated_at = T0;
  await runCatalogSync();
  assert.equal((await logs('catalog'))[1].metadata.mode, 'full');
  assert.equal((await product('P101')).validation_status, 'ok');
});

test('success rows of the old job are no starting point', { skip }, async () => {
  await q("INSERT INTO sync_logs (tenant_id, sync_type, status, started_at) VALUES (1, 'catalog', 'success', NOW()), (1, 'inventory', 'success', NOW())");
  await syncAll();
  assert.equal((await product()).validation_status, 'ok');
});

test('two runs at once: one works, the other leaves', { skip }, async () => {
  await Promise.all([runCatalogSync(), runCatalogSync()]);
  assert.equal((await logs('catalog')).length, 1);
  assert.equal(calls('A3').length, 1);
  // the nightly run waits instead
  await Promise.all([runCatalogSync({ full: true }), runCatalogSync({ full: true })]);
  assert.deepEqual((await logs('catalog')).map(l => l.status), ['success', 'success', 'success']);
});

test('a tenant without CottKart settings is skipped quietly', { skip }, async () => {
  await q("INSERT INTO tenants (id, name, slug, status) VALUES (2, 'Other', 'other', 'active')");
  await syncAll();
  await runInventorySync();
  assert.equal((await q('SELECT COUNT(*) AS n FROM sync_logs WHERE tenant_id = 2'))[0].n, 0);
  assert.equal((await logs('catalog')).length, 1);
  await q('DELETE FROM tenants WHERE id = 2');
});

test('variants are added, changed and taken away', { skip }, async () => {
  fake.products[0].variants = [V(1), V(2)];
  await syncAll();
  await age();
  Object.assign(fake.products[0], { variants: [V(2, { price: 110 }), V(3)], updated_at: NOW });
  await runCatalogSync({ full: true });
  const rows = await q('SELECT external_variant_id AS id, price, is_active FROM product_variants ORDER BY external_variant_id');
  assert.deepEqual(rows.map(r => [r.id, r.price, r.is_active]), [['1', '100.00', 0], ['2', '110.00', 1], ['3', '100.00', 1]]);
  assert.equal(await bumped('P10'), true);
});

test('products of a vendor that is not on ONDC are skipped; a new vendor is fetched', { skip }, async () => {
  fake.vendors.push({ ...structuredClone(VENDOR), id: 2, ondc_opt_in: false });
  fake.products.push({ ...structuredClone(PRODUCT), id: 11, vendor_id: 2 }, { ...structuredClone(PRODUCT), id: 12, vendor_id: 99 });
  await runCatalogSync();
  const [log] = await logs('catalog');
  assert.deepEqual([log.status, log.records_synced, log.metadata.skipped], ['success', 1, 2]);
  assert.equal((await vendor()).validation_status, 'ok');
  assert.equal(await vendor('2'), undefined);
});

test('a running sale sets the price', { skip }, async () => {
  fake.products = [...many(1, { sale_price: 199, sale_from: T0, sale_to: NOW + 3600 }), { ...structuredClone(PRODUCT), sale_price: 199, sale_to: NOW - 60 }];
  await syncAll();
  assert.deepEqual([(await product('P100')).price, (await product('P10')).price], ['199.00', '250.00']);
});

test('stock sync updates products and variants, and a vendor near the end of its licence is reported', { skip }, async () => {
  fake.vendors[0].fssai_valid_to = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10);
  fake.products[0].variants = [V(1)];
  await syncAll();
  assert.deepEqual((await logs('vendor'))[0].metadata.fssai_expiring, ['1']);
  Object.assign(fake.products[0], { stock: 0, updated_at: NOW });
  fake.products[0].variants[0].stock = 9;
  await runInventorySync();
  assert.deepEqual([(await product()).stock, (await variant('1')).stock], [0, 9]);
  const [log] = await logs('inventory');
  assert.deepEqual([log.status, log.records_synced], ['success', 2]);
});

test('W1 stock.changed: applied at once, older events ignored, unchanged stock is no change', { skip }, async () => {
  fake.products[0].variants = [V(1)];
  await syncAll();
  await age();
  await event('stock.changed', { product_id: 10, variant_id: null, stock: 0 }, NOW);
  assert.deepEqual([(await product()).stock, await bumped('P10')], [0, true]);
  await event('stock.changed', { product_id: 10, variant_id: null, stock: 7 }, NOW - 10);
  assert.equal((await product()).stock, 0);
  await age();
  await event('stock.changed', { product_id: 10, variant_id: null, stock: 0 }, NOW + 5);
  assert.equal(await bumped('P10'), false);
  await event('stock.changed', { product_id: 10, variant_id: 1, stock: 2 }, NOW);
  assert.deepEqual([(await variant('1')).stock, await bumped('P10')], [2, true]);
  // the product edit is older than the stock: the edit counts, its stock does not
  await event('product.updated', { ...structuredClone(fake.products[0]), name: 'Wild honey', stock: 99, updated_at: NOW - 5 });
  assert.deepEqual([(await product()).name, (await product()).stock, (await variant('1')).stock], ['Wild honey', 0, 2]);
  await event('stock.changed', { product_id: 12345, variant_id: null, stock: 1 }); // not on ONDC
  await assert.rejects(event('stock.changed', { product_id: 10, variant_id: null, stock: null }), /not a number/);
});

test('W2 product.updated: id only or whole, older data never wins, a vanished product is removed', { skip }, async () => {
  await syncAll();
  await age();
  Object.assign(fake.products[0], { price: 240, updated_at: NOW });
  await event('product.updated', { product_id: 10 });
  assert.deepEqual([(await product()).price, await bumped('P10')], ['240.00', true]);
  await event('product.updated', { ...structuredClone(fake.products[0]), price: 1, updated_at: NOW - 1 });
  assert.equal((await product()).price, '240.00');
  await event('product.updated', { ...structuredClone(fake.products[0]), hsn_code: null, updated_at: NOW + 1 });
  assert.deepEqual((await product()).validation_errors, ['HSN code is not 4 to 8 digits']);
  fake.products = [];
  await event('product.updated', { product_id: 10 }, NOW + 2);
  assert.equal((await product()).is_active, 0);
});

test('W3 product.deleted: off sale once, and an older update does not bring it back', { skip }, async () => {
  await syncAll();
  await age();
  await event('product.deleted', { product_id: 10 }, T0 - 1);
  assert.equal((await product()).is_active, 1);
  await event('product.deleted', { product_id: 10 }, NOW);
  assert.deepEqual([(await product()).is_active, (await product()).deleted_at.getTime(), await bumped('P10')], [0, NOW * 1000, true]);
  await event('product.updated', { product_id: 10 });
  assert.equal((await product()).is_active, 0);
});

test('W4 vendor.updated: a vendor that stops or starts selling takes its products along', { skip }, async () => {
  fake.products = many(2);
  await syncAll();
  await age();
  Object.assign(fake.vendors[0], { store_name: 'New name', updated_at: NOW });
  await event('vendor.updated', { vendor_id: 1 });
  assert.deepEqual([(await vendor()).business_name, await bumped('P100')], ['New name', false]);
  Object.assign(fake.vendors[0], { status: 'suspended', updated_at: NOW + 1 });
  await event('vendor.updated', { vendor_id: 1 });
  for (const id of ['P100', 'P101']) assert.deepEqual([(await product(id)).validation_status, await bumped(id)], ['excluded', true]);
  await age();
  Object.assign(fake.vendors[0], { status: 'active', updated_at: NOW - 1 }); // an old answer
  await event('vendor.updated', { vendor_id: 1 });
  assert.equal((await vendor()).status, 'suspended');
  fake.vendors[0].updated_at = NOW + 2;
  await event('vendor.updated', { vendor_id: 1 });
  assert.deepEqual([(await product('P100')).validation_status, await bumped('P100')], ['ok', true]);
  fake.vendors = [];
  await event('vendor.updated', { vendor_id: 1 }, NOW + 3);
  assert.deepEqual([(await vendor()).status, (await product('P100')).validation_status], ['suspended', 'excluded']);
});

test('the same new product twice at once is stored once', { skip }, async () => {
  await runVendorSync();
  await Promise.all([1, 2, 3].map(() => event('product.updated', { product_id: 10 })));
  assert.equal((await q("SELECT COUNT(*) AS n FROM products WHERE external_product_id = 'P10'"))[0].n, 1);
});

test('a full list that leaves out a large part takes nothing off sale, unless someone says it is right', { skip }, async t => {
  fake.products = many(40);
  await syncAll();
  fake.products.length = 20;
  const active = async () => (await q('SELECT COUNT(*) AS n FROM products WHERE is_active = 1 AND external_updated_at IS NOT NULL'))[0].n;
  await runCatalogSync({ full: true });
  assert.equal(await active(), 40);
  const last = (await logs('catalog')).at(-1);
  assert.deepEqual([last.status, /leaves out 20 of 40/.test(last.error_message)], ['failed', true]);
  process.env.ALLOW_MASS_REMOVAL = 'true';
  t.after(() => { delete process.env.ALLOW_MASS_REMOVAL; });
  await runCatalogSync({ full: true });
  assert.equal(await active(), 20);
});
