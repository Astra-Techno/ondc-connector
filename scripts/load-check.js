'use strict';
// How fast are we with the real amount of data? Syncs 56 shops and 650 products (half of them with 3 variants)
// from a fake CottKart, answers a live /search, then takes 1,000 stock webhooks at once. Fails when an event is lost
// or applied twice. No network; the database is EMPTIED, so its name must contain "test".
//   TEST_DB_NAME=ondc_test_load DB_HOST=127.0.0.1 DB_PORT=3399 DB_USER=root node scripts/load-check.js
if (!/test/.test(process.env.TEST_DB_NAME || '')) { console.error('TEST_DB_NAME must be set and contain "test"'); process.exit(1); }
process.env.LOG_LEVEL ||= 'error';
const assert = require('assert/strict');
const crypto = require('crypto');
const h = require('../tests/helpers/ondcApp');
const { startFakeCottkart, VENDOR, PRODUCT } = require('../tests/fixtures/fakeCottkart');
const { runVendorSync } = require('../src/jobs/vendorSync.job');
const { runCatalogSync } = require('../src/jobs/catalogSync.job');
const { startInbox } = require('../src/services/cottkart/inbox');

const VENDORS = 56, PRODUCTS = 650, EVENTS = 1000, AT_ONCE = 50, REPEATED = 100;
const started = Math.floor(Date.now() / 1000);
const dayAgo = started - 86400;
const times = [];
const timed = async (name, work) => {
  const from = process.hrtime.bigint();
  const result = await work();
  const ms = Number(process.hrtime.bigint() - from) / 1e6;
  times.push([name, `${Math.round(ms)} ms`]);
  return result;
};

const vendors = Array.from({ length: VENDORS }, (_, i) => ({ ...VENDOR, id: i + 1, store_name: `Shop ${i + 1}`, updated_at: dayAgo }));
const products = Array.from({ length: PRODUCTS }, (_, i) => ({ ...PRODUCT, id: i + 1, vendor_id: (i % VENDORS) + 1, name: `Product ${i + 1}`,
  stock: 50, updated_at: dayAgo, long_desc: PRODUCT.long_desc.repeat(10), images: Array(4).fill(PRODUCT.images[0]),
  variants: i % 2 ? [] : [250, 500, 1000].map((grams, n) => ({ id: (i + 1) * 10 + n, sku: `S${i}-${n}`, attributes: { weight: `${grams} g` },
    price: 100 * (n + 1), mrp: 120 * (n + 1), stock: 50, weight_grams: grams, images: [] })) }));

const main = async () => {
  await h.seed();
  const seed = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64');
  await h.pool.query('UPDATE tenant_ondc_config SET signing_private_key = ?', [seed]);
  const fake = await startFakeCottkart({ vendors, products });
  await h.linkCottkart(fake);

  await timed('first full sync, vendors', () => runVendorSync({ full: true }));
  await timed('first full sync, products', () => runCatalogSync({ full: true }));
  await timed('full sync again, nothing changed', () => runCatalogSync({ full: true }));
  const [[synced]] = await h.pool.query(`SELECT (SELECT COUNT(*) FROM vendors WHERE validation_status = 'ok') AS vendors,
    (SELECT COUNT(*) FROM products WHERE validation_status = 'ok') AS products`);
  assert.deepEqual([synced.vendors, synced.products], [VENDORS, PRODUCTS]);

  const app = h.startApp();
  const res = { status() { return this; }, json() { return this; } };
  h.reset();
  await timed('live /search: every on_search built, signed, logged and sent', () => app.handleSearch({ body: { context: h.context({ city: '*' }), message: { intent: {} } } }, res));
  assert.equal(h.sent.length, VENDORS);
  const sizes = h.sent.map(m => Buffer.byteLength(JSON.stringify(m)) / 1024).sort((a, b) => a - b);
  times.push(['on_search per provider', `smallest ${sizes[0].toFixed(0)} KB, largest ${sizes.at(-1).toFixed(0)} KB, all ${(sizes.reduce((a, b) => a + b) / 1024).toFixed(1)} MB`]);

  // 1,000 changes over 1,300 items, so many items change more than once; the last one must win
  const items = products.flatMap(p => (p.variants.length ? p.variants.map(v => ({ product_id: p.id, variant_id: v.id })) : [{ product_id: p.id, variant_id: null }]));
  const expected = new Map();
  const events = Array.from({ length: EVENTS }, (_, i) => {
    const item = items[(i * 7) % 600];
    const stock = i % 10 ? 1000 + i : 0;
    expected.set(`${item.product_id}-${item.variant_id ?? ''}`, stock);
    return [{ ...item, stock }, { event_id: `load-${i}`, entity_updated_at: started - EVENTS + i }];
  });
  const server = require('../server').listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const url = `http://127.0.0.1:${server.address().port}/webhooks/cottkart`;
  const queue = [...events, ...events.slice(0, REPEATED)]; // some are sent twice
  startInbox(); // as on the real server: looks every 5 seconds
  const answers = { received: 0, duplicate: 0 };
  let slowest = 0;
  await timed(`${EVENTS} stock webhooks sent, stored and applied`, async () => {
    await timed(`${EVENTS} stock webhooks received (+ ${REPEATED} repeats), ${AT_ONCE} at once`, () => Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let next; (next = queue.shift());) {
        const from = Date.now();
        const answer = await fake.sendWebhook(url, 'stock.changed', ...next);
        assert.equal(answer.status, 200);
        answers[(await answer.json()).duplicate ? 'duplicate' : 'received']++;
        slowest = Math.max(slowest, Date.now() - from);
      }
    })));
    for (let open = 1; open; await new Promise(r => setTimeout(r, 50))) {
      [[{ open }]] = await h.pool.query("SELECT COUNT(*) AS open FROM cottkart_events WHERE status NOT IN ('done', 'skipped_stale', 'dead')");
      if (Date.now() / 1000 - started > 600) throw new Error(`${open} events still waiting`);
    }
  });
  times.push(['slowest single webhook answer', `${slowest} ms`]);

  const [byStatus] = await h.pool.query('SELECT status, COUNT(*) AS n, MAX(attempts) AS attempts FROM cottkart_events GROUP BY status');
  times.push(['events', byStatus.map(r => `${r.n} ${r.status}`).join(', ')]);
  assert.deepEqual(answers, { received: EVENTS, duplicate: REPEATED });
  assert.ok(byStatus.every(r => ['done', 'skipped_stale'].includes(r.status) && r.attempts === 1), 'an event failed or was handled twice');
  const [stocks] = await h.pool.query(`SELECT p.external_product_id AS id, v.external_variant_id AS variant, COALESCE(v.stock, p.stock) AS stock
    FROM products p LEFT JOIN product_variants v ON v.product_id = p.id WHERE p.external_updated_at IS NOT NULL`);
  const now = new Map(stocks.map(s => [`${s.id.slice(1)}-${s.variant ?? ''}`, s.stock]));
  for (const item of items) {
    const key = `${item.product_id}-${item.variant_id ?? ''}`;
    assert.equal(now.get(key), expected.get(key) ?? 50, `stock of ${key}`);
  }
  for (const [name, value] of times) console.log(`${name.padEnd(62)} ${value}`);
  console.log('nothing lost, nothing applied twice');
};

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
