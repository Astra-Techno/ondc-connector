const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const d = require('./helpers/liveCatalogData');
const { runIncrementalPush } = require('../src/services/ondc/incrementalPush');

const now = () => Math.floor(Date.now() / 1000);
const iso = secondsAgo => new Date((now() - secondsAgo) * 1000).toISOString();
const ack = () => ({ message: { ack: { status: 'ACK' } } });
const nack = (code, message = '') => ({ message: { ack: { status: 'NACK' } }, error: { code, message } });

// Everything was listed and last changed an hour ago; a test then changes rows `secondsAgo`.
const touch = (table, where, set, secondsAgo = 90) =>
  h.pool.query(`UPDATE ${table} SET ${set}, updated_at = FROM_UNIXTIME(?) WHERE ${where}`, [now() - secondsAgo]);

let app, vendor;
before(async () => { if (!skip) await h.seed(); });
after(() => h.pool.end());
beforeEach(async () => {
  if (skip) return;
  await d.clear();
  h.reset();
  app = h.startApp();
  vendor = await d.addVendor();
  await d.addProduct(vendor);
  await d.addProduct(vendor, { external_product_id: 'P11', name: 'Oil' });
  const withVariants = await d.addProduct(vendor, { external_product_id: 'P12', name: 'Tea' });
  await d.addVariant(withVariants, { external_variant_id: '1', attributes: { weight: '100 g' } });
  await d.addVariant(withVariants, { external_variant_id: '2', attributes: { weight: '250 g' } });
  await touch('vendors', '1', 'ondc_registered_at = NOW()', 3600);
  await touch('products', '1', 'ondc_synced_at = NOW()', 3600);
  await touch('product_variants', '1', 'is_active = 1', 3600);
});

const request = (list, over) => h.call(app.handleSearch,
  { intent: { tags: [{ code: 'catalog_inc', list: Object.entries(list).map(([code, value]) => ({ code, value })) }] } },
  h.context({ city: '*', message_id: 'req-1', ...over }));
const start = over => request({ mode: 'start', start_time: iso(600) }, over);
const push = (everyChange = true) => runIncrementalPush({ everyChange });
const subs = async () => (await h.pool.query('SELECT *, UNIX_TIMESTAMP(last_pushed_at) AS pushed FROM catalog_subscriptions ORDER BY id'))[0];
const ids = (message = h.sent.at(-1)) => message.message.catalog['bpp/providers'].flatMap(p => p.items?.map(i => i.id) ?? `disable ${p.id}`);

test('start: later changes are pushed as full records, once, in the same transaction', { skip }, async () => {
  assert.equal((await start()).message.ack.status, 'ACK');
  assert.equal(h.sent.length, 0);

  await touch('products', "external_product_id = 'P10'", 'price = 99');
  await push();
  assert.equal(h.sent.length, 1);
  const [m] = h.sent;
  assert.equal(m.context.transaction_id, 'txn-1');
  assert.ok(m.context.message_id && m.context.message_id !== 'req-1');
  assert.equal(m.headers['X-ONDC-Search-Response'], 'inc');
  assert.deepEqual(Object.keys(m.message.catalog), ['bpp/providers']);
  assert.deepEqual(Object.keys(m.message.catalog['bpp/providers'][0]), ['id', 'items']);
  assert.deepEqual(ids(), ['P10']);
  const [item] = m.message.catalog['bpp/providers'][0].items;
  assert.equal(item.price.value, '99.00');
  assert.equal(item.time.label, 'enable');
  assert.ok(item['@ondc/org/contact_details_consumer_care'] && item.quantity.unitized.measure && item.descriptor.images.length);

  await push();
  assert.equal(h.sent.length, 1);
});

test('each tenant gets one sync_logs row per run that sent something, of its own type', { skip }, async () => {
  await h.pool.query('DELETE FROM sync_logs');
  const logs = async () => (await h.pool.query('SELECT * FROM sync_logs ORDER BY id'))[0];
  await start();
  await start({ transaction_id: 'txn-2' });
  await push();
  assert.deepEqual(await logs(), []); // nothing had changed
  await touch('products', "external_product_id IN ('P10', 'P11')", 'price = 99');
  h.setBuyerAnswer(() => nack('20000'));
  await push();
  h.setBuyerAnswer(ack);
  await push();
  const rows = await logs();
  assert.deepEqual(rows.map(r => [r.tenant_id, r.sync_type, r.status, r.records_synced, r.records_failed, r.metadata.subscribers]),
    [[1, 'incremental_push', 'failed', 0, 4, 2], [1, 'incremental_push', 'success', 4, 0, 2]]);
  assert.match(rows[0].error_message, /buyer.example/);
  assert.ok(rows.every(r => r.started_at && r.completed_at));
});

test('a /search with a finder fee above our limit: NACK 41001 with the limit, no catalog and no subscription', { skip }, async () => {
  const search = (amount, type = 'percent') => h.call(app.handleSearch, { intent: {
    payment: { '@ondc/org/buyer_app_finder_fee_type': type, '@ondc/org/buyer_app_finder_fee_amount': amount },
    tags: [{ code: 'catalog_inc', list: [{ code: 'mode', value: 'start' }] }] } }, h.context({ city: '*' }));
  for (const bad of ['3.01', '-1', 'lots']) {
    const { message } = await search(bad);
    assert.deepEqual([message.ack.status, message.error.code], ['NACK', '41001'], bad);
    assert.deepEqual(message.ack.tags[0].list.at(-1), { code: 'finder_fee_amount_max', value: '3' });
  }
  assert.deepEqual([await subs(), h.sent], [[], []]);
  for (const [amount, type] of [['3', 'percent'], ['50', 'amount'], ['', 'percent']]) assert.equal((await search(amount, type)).message.ack.status, 'ACK');
  assert.equal((await subs()).length, 1);
});

test('in production, ONDC test catalogs get no subscription; the production catalog does', { skip }, async () => {
  const was = process.env.ONDC_ENV;
  process.env.ONDC_ENV = 'prod';
  try {
    for (const bap_id of ['qa-gcr.ondc.org', 'dev-gcr.ondc.org', 'pre-prod.gcr.ondc.org'])
      assert.equal((await start({ bap_id, transaction_id: bap_id })).message.ack.status, 'ACK', bap_id);
    assert.deepEqual(await subs(), []);
    await start({ bap_id: 'gcr.ondc.org' });
    assert.deepEqual((await subs()).map(s => s.bap_id), ['gcr.ondc.org']);
  } finally {
    if (was === undefined) delete process.env.ONDC_ENV; else process.env.ONDC_ENV = was;
  }
  await start({ bap_id: 'qa-gcr.ondc.org', transaction_id: 'txn-qa' }); // outside production, test catalogs subscribe as before
  assert.equal((await subs()).length, 2);
});

test('start twice is one subscription that keeps its place; without start_time it begins at the request', { skip }, async () => {
  await start();
  const [before1] = await subs();
  await request({ mode: 'start', start_time: iso(5) });
  const rows = await subs();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pushed, before1.pushed);

  await request({ mode: 'start' }, { transaction_id: 'txn-2', timestamp: iso(300) });
  const second = (await subs())[1];
  assert.ok(Math.abs(Number(second.pushed) - (now() - 300)) <= 2);
});

test('stop ends only the subscription with that transaction_id and buyer app', { skip }, async () => {
  await start();
  await start({ transaction_id: 'txn-2' });
  await request({ mode: 'stop' }, { bap_id: 'other.example' });
  assert.deepEqual((await subs()).map(s => s.is_active), [1, 1]);
  await request({ mode: 'stop' });
  assert.deepEqual((await subs()).map(s => s.is_active), [0, 1]);

  await touch('products', "external_product_id = 'P10'", 'price = 99');
  await push();
  assert.deepEqual(h.sent.map(m => m.context.transaction_id), ['txn-2']);
});

test('a time window gets one answer with the changes in it, and no answer when there are none', { skip }, async () => {
  await touch('products', "external_product_id = 'P10'", 'price = 99', 500);
  await touch('products', "external_product_id = 'P11'", 'price = 98', 100);
  await request({ start_time: iso(600), end_time: iso(400) });
  assert.equal(h.sent.length, 1);
  assert.deepEqual(ids(), ['P10']);
  assert.deepEqual([h.sent[0].context.transaction_id, h.sent[0].context.message_id], ['txn-1', 'req-1']);
  assert.equal(h.sent[0].headers['X-ONDC-Search-Response'], 'inc');
  assert.equal((await subs()).length, 0);

  h.reset();
  await request({ start_time: iso(300), end_time: iso(200) });
  await request({});
  await request({ start_time: 'yesterday', end_time: iso(0) });
  assert.equal(h.sent.length, 0);
});

test('nothing is pushed when nothing changed', { skip }, async () => {
  await start();
  await push(); await push(false);
  assert.equal(h.sent.length, 0);
});

test('stock reaching 0 goes out on the 1-minute run, other changes wait for the 5-minute run', { skip }, async () => {
  await start();
  await touch('products', "external_product_id = 'P10'", 'price = 99');
  await push(false);
  assert.equal(h.sent.length, 0);

  await touch('product_variants', "external_variant_id = '2'", 'stock = 0');
  await push(false);
  assert.deepEqual(ids(), ['P10', 'P12-V2']); // the waiting change goes along: one cursor per subscription
  const item = h.sent[0].message.catalog['bpp/providers'][0].items[1];
  assert.deepEqual([item.time.label, item.quantity.available.count, item.quantity.maximum.count], ['enable', '0', '0']);
});

test('a NACK or no answer is retried with the same changes until the ACK', { skip }, async () => {
  await start();
  await touch('products', "external_product_id = 'P10'", 'price = 99');
  const [{ pushed }] = await subs();

  h.setBuyerAnswer(() => nack('20000', 'try later'));
  await push();
  h.setBuyerAnswer(() => { throw new Error('ETIMEDOUT'); });
  await push();
  assert.equal((await subs())[0].pushed, pushed);

  h.setBuyerAnswer(ack);
  await push();
  assert.deepEqual(h.sent.map(m => ids(m)), [['P10'], ['P10'], ['P10']]);
  assert.ok((await subs())[0].pushed > pushed);
  await push();
  assert.equal(h.sent.length, 3);
});

test('records the buyer app does not know are dropped, so they cannot block the rest', { skip }, async () => {
  await start();
  await touch('products', "external_product_id IN ('P10', 'P11')", 'price = 99');
  h.setBuyerAnswer(m => (ids(m).includes('P10') ? nack('20005', '[{"provider_id":"21","item_id":"P10"}]') : ack()));
  await push();
  assert.deepEqual(h.sent.map(m => ids(m)), [['P10', 'P11'], ['P11']]);
  await push();
  assert.equal(h.sent.length, 2);
});

test('a change during a push is in the next push', { skip }, async () => {
  await start();
  await touch('products', "external_product_id = 'P10'", 'price = 99');
  h.setBuyerAnswer(async () => {
    await h.pool.query("UPDATE products SET price = 88 WHERE external_product_id IN ('P10', 'P11')");
    return ack();
  });
  await push();
  assert.deepEqual(ids(), ['P10']);

  h.setBuyerAnswer(ack);
  await new Promise(r => setTimeout(r, 4000));
  await h.pool.query("UPDATE products SET updated_at = updated_at - INTERVAL 58 SECOND WHERE price = 88"); // past the commit margin
  await push();
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.sent[1].message.catalog['bpp/providers'][0].items.map(i => [i.id, i.price.value]), [['P10', '88.00'], ['P11', '88.00']]);
});

test('excluded, deleted, inactive and failing items go out as disabled, but only if they were ever listed', { skip }, async () => {
  for (const n of [13, 14, 15]) await d.addProduct(vendor, { external_product_id: `P${n}`, ondc_synced_at: n === 15 ? null : '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00' });
  await start();
  await touch('products', "external_product_id = 'P10'", "validation_status = 'excluded', images = NULL, mrp = NULL");
  await touch('products', "external_product_id = 'P11'", 'deleted_at = NOW(), is_active = 0');
  await touch('products', "external_product_id = 'P13'", 'is_active = 0');
  await touch('products', "external_product_id = 'P14'", "name = 'Stale'");
  await touch('products', "external_product_id = 'P15'", "validation_status = 'excluded'");
  await touch('product_variants', "external_variant_id = '2'", 'is_active = 0');
  d.refuse.add('Stale');
  await push(false);
  const { items } = h.sent[0].message.catalog['bpp/providers'][0];
  assert.deepEqual(items.map(i => i.id), ['P10', 'P11', 'P12-V2', 'P13', 'P14']);
  for (const i of items) assert.deepEqual([i.time.label, i.quantity.available.count], ['disable', '0']);
});

test('a vendor that may no longer sell is disabled without items; one never listed is not mentioned', { skip }, async () => {
  const fresh = await d.addVendor({ external_vendor_id: '22', updated_at: '2026-01-01 00:00:00' });
  await d.addProduct(fresh, { external_product_id: 'P20', updated_at: '2026-01-01 00:00:00' });
  await start();
  await touch('vendors', "external_vendor_id IN ('21', '22')", "status = 'suspended'");
  await touch('products', '1', 'price = 99');
  await push(false);
  assert.deepEqual(h.sent.length, 1);
  const [p, ...others] = h.sent[0].message.catalog['bpp/providers'];
  assert.equal(others.length, 0);
  assert.deepEqual(Object.keys(p), ['id', 'time']);
  assert.deepEqual([p.id, p.time.label], ['21', 'disable']);
});

test('all subscribers are served, and two runs at once push once', { skip }, async () => {
  await start();
  await start({ bap_id: 'second.example', bap_uri: 'https://second.example' });
  await touch('products', "external_product_id = 'P10'", 'price = 99');
  h.setBuyerAnswer(async m => {
    await new Promise(r => setTimeout(r, 100));
    return m.context.bap_id === 'buyer.example' ? nack('20000') : ack();
  });
  await Promise.all([push(), push()]);
  assert.deepEqual(h.sent.map(m => m.context.bap_id).sort(), ['buyer.example', 'second.example']);
  h.reset();
  await push();
  assert.deepEqual(h.sent.map(m => m.context.bap_id), ['buyer.example']);
});

test('a buyer app that refuses the changes for a day is switched off; one that does not answer is not; asking again starts it', { skip }, async () => {
  await start();
  await touch('products', "external_product_id = 'P10'", 'price = 99');
  const dayLater = () => h.pool.query('UPDATE catalog_subscriptions SET refused_since = NOW() - INTERVAL 25 HOUR WHERE refused_since IS NOT NULL');
  h.setBuyerAnswer(() => ({}));
  await push(); await dayLater(); await push();
  assert.deepEqual((await subs()).map(s => [s.is_active, s.refused_since]), [[1, null]]);
  h.setBuyerAnswer(() => nack('20000'));
  await push();
  assert.deepEqual((await subs()).map(s => [s.is_active, !!s.refused_since]), [[1, true]]);
  await dayLater(); await push();
  assert.equal((await subs())[0].is_active, 0);
  h.reset();
  await start(); await push();
  assert.deepEqual((await subs()).map(s => [s.is_active, s.refused_since]), [[1, null]]);
  assert.deepEqual(ids(), ['P10']);
});

test('an HTTP 403 counts as a refusal, a 500 does not', { skip }, async () => {
  await start();
  await touch('products', "external_product_id = 'P10'", 'price = 99');
  const httpError = status => () => { throw Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: {} } }); };
  h.setBuyerAnswer(httpError(500));
  await push();
  assert.deepEqual((await subs()).map(s => [s.is_active, s.refused_since]), [[1, null]]);
  h.setBuyerAnswer(httpError(403));
  await push();
  assert.deepEqual((await subs()).map(s => [s.is_active, !!s.refused_since]), [[1, true]]);
});
