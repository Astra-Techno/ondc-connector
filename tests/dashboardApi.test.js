// The endpoints behind the dashboard, over HTTP with real API keys. Tenant 2 must never see or change anything of tenant 1.
const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, confirmLive, calls } = require('./helpers/liveOrder');
const { hashApiKey, apiKeyPrefix } = require('../src/utils/apiKey');
const { runInbox } = require('../src/services/cottkart/inbox');
const { runOutbox, enqueue } = require('../src/services/cottkart/outbox');
const { retryCallbacks } = require('../src/services/ondc/orderEvents');
const { updateOrderStatus } = require('../src/services/ondc/order.service');

const MINE = 'ck_live_tenant_one', OTHER = 'ck_live_tenant_two';
let fake, server, base;
const q = async (sql, params) => (await h.pool.query(sql, params))[0];
const api = async (method, path, { key = MINE, body } = {}) => {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'X-API-Key': key, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, ...JSON.parse(text) };
};
const addKey = (tenantId, key, over = {}) => q('INSERT INTO api_keys SET ?', [{ tenant_id: tenantId, name: 'k', key_hash: hashApiKey(key), key_prefix: apiKeyPrefix(key), ...over }]);

before(async () => {
  if (skip) return;
  fake = await startLive();
  await q("INSERT INTO tenants (id, name, slug, status) VALUES (2, 'Other', 'other', 'active')");
  await addKey(1, MINE); await addKey(2, OTHER);
  server = require('../server').listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  if (skip) return;
  await clean(fake);
  await q('DELETE FROM cottkart_events'); await q('DELETE FROM sync_logs');
  for (const table of ['vendors', 'products']) await q(`UPDATE ${table} SET validation_status = NULL, validation_errors = NULL, external_updated_at = NULL`);
});
after(async () => { server?.close(); await fake?.close(); await h.pool.end(); });

test('every new endpoint needs a key', { skip }, async () => {
  for (const [method, path] of [['GET', '/dashboard/cottkart'], ['POST', '/dashboard/cottkart/sync'], ['POST', '/dashboard/cottkart/events/1/retry'],
    ['POST', '/dashboard/cottkart/outbox/1/retry'], ['GET', '/orders/o/events'], ['POST', '/orders/o/events/1/retry'], ['POST', '/tenant/api-key']]) {
    assert.equal((await api(method, path, { key: 'wrong' })).status, 401, path);
  }
});

// ─── Eligibility ─────────────────────────────────────────────────────────────

test('vendors and products: the validator errors, filters, search and totals', { skip }, async () => {
  await q(`UPDATE vendors SET validation_status = 'excluded', validation_errors = '["KYC is not verified"]', bank_account = '123456789012' WHERE id = 1`);
  await q("UPDATE vendors SET validation_status = 'ok' WHERE id = 5");
  await q(`UPDATE products SET validation_status = 'excluded', validation_errors = '["HSN code is not 4 to 8 digits"]' WHERE external_product_id = 'P5'`);
  await q("UPDATE products SET validation_status = 'ok' WHERE external_product_id = 'P9'");

  const vendors = await api('GET', '/vendors?validation_status=excluded');
  assert.deepEqual([vendors.data.total, vendors.data.vendors.map(v => [v.external_vendor_id, v.validation_errors])], [1, [['5', ['KYC is not verified']]]]);
  assert.ok(!vendors.text.includes('123456789012') && !(await api('GET', '/vendors/5')).text.includes('123456789012'));
  assert.deepEqual((await api('GET', '/vendors?validation_status=unchecked')).data.vendors.map(v => v.external_vendor_id), ['7']);
  assert.deepEqual((await api('GET', '/vendors?search=nine')).data.vendors.map(v => v.external_vendor_id), ['9']);

  const products = (await api('GET', '/catalog/products?validation_status=excluded')).data;
  assert.deepEqual([products.total, products.products.map(p => [p.external_product_id, p.external_vendor_id, p.validation_errors])],
    [1, [['P5', '5', ['HSN code is not 4 to 8 digits']]]]);
  assert.deepEqual((await api('GET', '/catalog/products?search=dal&vendor_id=9')).data.products.map(p => p.external_product_id), ['P9']);
  assert.equal((await api('GET', '/catalog/products?vendor_id=9&limit=1')).data.total, 1);

  assert.deepEqual([(await api('GET', '/vendors', { key: OTHER })).data.total, (await api('GET', '/catalog/products', { key: OTHER })).data.total], [0, 0]);
});

test('city code: set on a CottKart vendor, checked, and only for this tenant', { skip }, async () => {
  const [{ std_city_code: was }] = await q("SELECT std_city_code FROM vendors WHERE external_vendor_id = '5'");
  await q("UPDATE vendors SET external_updated_at = NOW(), std_city_code = 'std:044' WHERE external_vendor_id = '5'");
  for (const bad of ['0427', 'std:427', 'std:0427; DROP', 'std:0427123', null])
    assert.equal((await api('PUT', '/vendors/5/city-code', { body: { std_city_code: bad } })).status, 400, String(bad));
  assert.equal((await api('PUT', '/vendors/5/city-code', { key: OTHER, body: { std_city_code: 'std:0427' } })).status, 404);
  assert.equal((await api('PUT', '/vendors/5/city-code', { body: { std_city_code: 'std:0427' } })).status, 200);
  assert.deepEqual(await q("SELECT std_city_code FROM vendors WHERE external_vendor_id = '5'"), [{ std_city_code: 'std:0427' }]);
  await q("UPDATE vendors SET std_city_code = ? WHERE external_vendor_id = '5'", [was]);
});

test('what came from CottKart is not changed here (409), own test data is', { skip }, async () => {
  await q("UPDATE vendors SET external_updated_at = NOW() WHERE external_vendor_id = '5'");
  await q("UPDATE products SET external_updated_at = NOW() WHERE external_product_id = 'P5'");
  const before = JSON.stringify([await q('SELECT * FROM vendors'), await q('SELECT * FROM products')]);
  const stock = (...ids) => ({ body: { inventory: ids.map(product_id => ({ product_id, stock: 3 })) } });
  for (const [method, path, options] of [['PUT', '/vendors/5', { body: { business_name: 'X' } }], ['POST', '/catalog/inventory', stock('P9', 'P5')], ['DELETE', '/catalog/products/P5']]) {
    const answer = await api(method, path, options);
    assert.deepEqual([answer.status, /CottKart/.test(answer.message)], [409, true], path);
  }
  assert.equal(JSON.stringify([await q('SELECT * FROM vendors'), await q('SELECT * FROM products')]), before);

  assert.equal((await api('PUT', '/vendors/9', { body: { business_name: 'Shop Nine' } })).status, 200);
  assert.deepEqual((await api('POST', '/catalog/inventory', stock('P9', 'nope'))).data, { total: 2, updated: 1, failed: 1 });
  assert.equal((await api('DELETE', '/catalog/products/P9')).status, 200);
  assert.deepEqual((await q("SELECT stock, is_active FROM products WHERE external_product_id = 'P9'"))[0], { stock: 3, is_active: 0 });
  await q("UPDATE products SET is_active = 1, stock = 10 WHERE external_product_id = 'P9'");
});

test('dashboard figures leave certification orders out', { skip }, async () => {
  for (const [id, is_test] of [['live-1', 0], ['cert-1', 1]]) await q('INSERT INTO ondc_orders SET ?', [{ tenant_id: 1, ondc_order_id: id, status: 'delivered', total_amount: 100, is_test }]);
  const { orders, recent_orders } = (await api('GET', '/dashboard/stats')).data;
  assert.deepEqual([orders.total, Number(orders.delivered), Number(orders.revenue), recent_orders.map(o => o.ondc_order_id)], [1, 1, 100, ['live-1']]);
  const list = (await api('GET', '/orders')).data;
  assert.deepEqual([list.total, list.revenue], [2, 100]);
});

test('stored messages are shown without names, phones, addresses and positions', { skip }, async () => {
  const end = { person: { name: 'Asha Rao' }, contact: { phone: '9000012345', email: 'asha@mail.example' }, location: { gps: '13.08123,80.27123', address: { name: 'Asha Rao', building: '12 Rose Villa', locality: 'Anna Salai', city: 'Chennai', area_code: '600001' } } };
  const messages = { on_status: { order: { id: 'o1', state: 'Accepted', billing: { name: 'Asha Rao', phone: 9000012345, email: 'asha@mail.example', address: '12 Rose Villa' }, fulfillments: [{ id: 'f1', type: 'Delivery', agent: { name: 'Ravi' }, end }] } },
    issue: { issue: { id: 'i1', status: 'OPEN', complainant_info: end, actors: [{ id: 'B1', info: { person: { name: 'Asha Rao' }, contact: { phone: '9000012345' } } }] } } };
  for (const [action, message] of Object.entries(messages)) await q('INSERT INTO ondc_transactions SET ?', [{ tenant_id: 1, action, direction: 'inbound', transaction_id: 'mask-1', status: 'success',
    request_payload: JSON.stringify({ context: { action }, message }), response_payload: JSON.stringify({ message: { ack: { status: 'ACK' } } }) }]);
  for (const path of ['/dashboard/transactions', '/dashboard/igm-flow/mask-1']) {
    const { status, text, data } = await api('GET', path);
    assert.equal(status, 200);
    assert.doesNotMatch(text, /Asha|Ravi|90000|asha@|13\.08|Rose|Anna/, path);
    const { order } = (data.transactions || data.steps).find(t => t.action === 'on_status').payload.message;
    assert.deepEqual([order.state, order.fulfillments[0].end.location.address.area_code, order.billing.phone], ['Accepted', '600001', '******2345']);
  }
});

// ─── CottKart link ───────────────────────────────────────────────────────────

const addEvent = (over = {}) => q('INSERT INTO cottkart_events SET ?', [{ tenant_id: 1, event_id: `e${Math.random()}`, event: 'stock.changed', entity_type: 'product',
  entity_id: '5', entity_updated_at: new Date(), payload: JSON.stringify({ data: { product_id: 5, buyer: 'Asha' } }), status: 'dead', attempts: 9, last_error: 'boom', ...over }]);

test('link page: backlog, errors, last runs and health, without payloads or another tenant', { skip }, async () => {
  await addEvent(); await addEvent({ status: 'failed', last_error: 'later' }); await addEvent({ status: 'done' }); await addEvent({ tenant_id: 2, last_error: 'not yours' });
  await enqueue({ tenantId: 1, kind: 'cancel', ref: 'order-1', dedupeKey: 'a', body: { secret: 'Asha' } });
  await q(`INSERT INTO sync_logs (tenant_id, sync_type, status, completed_at, error_message) VALUES
    (1, 'catalog', 'success', '2026-12-01 10:00:00', NULL), (1, 'catalog', 'failed', NOW(), 'A3 page 1 has no data list'), (2, 'catalog', 'success', NOW(), NULL)`);

  const { data, text } = await api('GET', '/dashboard/cottkart');
  assert.equal(data.status, 'ok');
  assert.deepEqual(data.inbox.counts, { dead: 1, failed: 1 });
  assert.deepEqual(data.inbox.events.map(e => [e.status, e.last_error]), [['dead', 'boom'], ['failed', 'later']]);
  assert.deepEqual([data.outbox.counts, data.outbox.jobs.map(j => [j.kind, j.ondc_ref, j.status])], [{ pending: 1 }, [['cancel', 'order-1', 'pending']]]);
  assert.deepEqual(data.syncs.map(s => [s.sync_type, s.status, s.error_message, !!s.last_success_at]), [['catalog', 'failed', 'A3 page 1 has no data list', true]]);
  assert.ok(!text.includes('Asha'));

  const other = (await api('GET', '/dashboard/cottkart', { key: OTHER })).data;
  assert.deepEqual([other.status, other.inbox.counts, other.outbox.jobs, other.syncs.length], ['not_configured', { dead: 1 }, [], 1]);
});

test('a dead webhook event is handled after a retry; the retry works once and only for its tenant', { skip }, async () => {
  const at = Math.floor(Date.now() / 1000);
  await q("UPDATE products SET external_updated_at = '2026-01-01', stock = 10 WHERE external_product_id = 'P5'");
  const { insertId } = await addEvent({ payload: JSON.stringify({ event: 'stock.changed', data: { product_id: 5, variant_id: null, stock: 3, updated_at: at }, occurred_at: at, entity_updated_at: at }) });
  const path = `/dashboard/cottkart/events/${insertId}/retry`;
  assert.equal((await api('POST', path, { key: OTHER })).status, 409);
  assert.equal((await q('SELECT status FROM cottkart_events'))[0].status, 'dead');
  assert.deepEqual((await Promise.all([api('POST', path), api('POST', path)])).map(r => r.status).sort(), [200, 409]);
  await runInbox();
  const [event] = await q('SELECT status, attempts, last_error FROM cottkart_events');
  assert.deepEqual({ ...event }, { status: 'done', attempts: 1, last_error: null });
  assert.equal((await api('POST', path)).status, 409);
});

test('a dead cancel is sent after a retry, once; a dead release is not retried because its order was cancelled', { skip }, async () => {
  await confirmLive(h.startApp());
  const [{ cottkart_order_id: id }] = await q('SELECT cottkart_order_id FROM ondc_orders');
  await q('DELETE FROM cottkart_outbox');
  await enqueue({ tenantId: 1, kind: 'cancel', ref: 'order-1', dedupeKey: 'a', params: { id }, body: { ondc_cancel_reason_code: '998', requested_by: 'system' } });
  await enqueue({ tenantId: 1, kind: 'release', ref: 'order-1', dedupeKey: 'b', params: { id } });
  await q("UPDATE cottkart_outbox SET status = 'dead', attempts = 10, last_error = 'x'");
  await q("UPDATE ondc_orders SET last_push_error = 'cancel not delivered to CottKart: x'");
  const jobs = Object.fromEntries((await api('GET', '/dashboard/cottkart')).data.outbox.jobs.map(j => [j.kind, j]));
  assert.ok(jobs.release.final && !jobs.cancel.final);
  const retry = (job, key) => api('POST', `/dashboard/cottkart/outbox/${job.id}/retry`, { key });
  assert.equal((await retry(jobs.cancel, OTHER)).status, 409);
  assert.equal((await retry(jobs.release)).status, 409);
  assert.deepEqual((await Promise.all([retry(jobs.cancel), retry(jobs.cancel)])).map(r => r.status).sort(), [200, 409]);
  await runOutbox(); await runOutbox();
  assert.equal(calls(fake, 'B5').length, 1);
  assert.deepEqual((await q('SELECT kind, status FROM cottkart_outbox ORDER BY kind')).map(j => `${j.kind} ${j.status}`).sort(), ['cancel done', 'release dead']);
  assert.equal((await q('SELECT last_push_error FROM ondc_orders'))[0].last_push_error, null);
});

test('sync button: vendors and products of this tenant only; not without CottKart settings', { skip }, async () => {
  assert.equal((await api('POST', '/dashboard/cottkart/sync', { key: OTHER })).status, 409);
  assert.equal((await api('POST', '/dashboard/cottkart/sync')).status, 202);
  let runs = [];
  for (let i = 0; i < 50 && runs.length < 2; i++) { await h.settle(); runs = await q("SELECT tenant_id, sync_type, status FROM sync_logs WHERE status <> 'pending' ORDER BY id"); }
  assert.deepEqual(runs.map(r => [r.tenant_id, r.sync_type]), [[1, 'vendor'], [1, 'catalog']]);
});

// ─── Orders ──────────────────────────────────────────────────────────────────

test('order events show the callback state; a failed one is sent again once', { skip }, async () => {
  await confirmLive(h.startApp());
  await q('DELETE FROM ondc_order_events');
  await updateOrderStatus('order-1', 'packed', { source: 'cottkart', callback: true });
  await q("UPDATE ondc_order_events SET callback = 'failed', callback_attempts = 9, callback_error = 'no ACK [502]'");
  const [event] = (await api('GET', '/orders/order-1/events')).data;
  assert.deepEqual([event.to_status, event.callback, event.callback_error, event.can_retry], ['packed', 'failed', 'no ACK [502]', true]);
  const path = `/orders/order-1/events/${event.id}/retry`;
  assert.equal((await api('GET', '/orders/order-1/events', { key: OTHER })).status, 404);
  assert.equal((await api('POST', path, { key: OTHER })).status, 404);
  h.reset();
  assert.deepEqual((await Promise.all([api('POST', path), api('POST', path)])).map(r => r.status).sort(), [200, 409]);
  await retryCallbacks(); await retryCallbacks();
  assert.deepEqual(h.sent.map(p => `${p.context.action} ${p.message.order.fulfillments[0].state.descriptor.code}`), ['on_status Packed']);
  assert.equal((await api('GET', '/orders/order-1/events')).data[0].callback, 'sent');
});

test('an older failed update is not sent after a later one arrived', { skip }, async () => {
  await confirmLive(h.startApp());
  await q('DELETE FROM ondc_order_events');
  await updateOrderStatus('order-1', 'packed', { callback: true });
  await q("UPDATE ondc_order_events SET callback = 'failed'");
  await updateOrderStatus('order-1', 'agent_assigned', { callback: true });
  await q("UPDATE ondc_order_events SET callback = 'sent' WHERE callback = 'pending'");
  const [old] = (await api('GET', '/orders/order-1/events')).data;
  assert.equal(old.can_retry, false);
  assert.equal((await api('POST', `/orders/order-1/events/${old.id}/retry`)).status, 409);
});

test('order detail has the live fields and no whole messages', { skip }, async () => {
  await confirmLive(h.startApp());
  await q("UPDATE ondc_orders SET awb = 'AWB1', tracking_url = 'https://t.example/1', invoice_url = 'https://i.example/1', last_push_error = 'x'");
  for (const order of [(await api('GET', '/orders/order-1')).data, (await api('GET', '/orders')).data.orders[0]]) {
    assert.deepEqual([order.confirm_state, order.awb, order.tracking_url, order.invoice_url, order.last_push_error, order.is_test],
      ['accepted', 'AWB1', 'https://t.example/1', 'https://i.example/1', 'x', 0]);
    assert.deepEqual([order.bap_id, order.provider_id, order.buyer_name], ['buyer.example', '5', 'Asha']);
    assert.ok(!('raw_payload' in order) && !('on_confirm' in order) && !('buyer_info' in order));
  }
  assert.equal((await api('GET', '/orders/order-1', { key: OTHER })).status, 404);
});

test('status by hand: refused for a live order, as before for a certification order', { skip }, async () => {
  await confirmLive(h.startApp());
  const set = (status, key) => api('PUT', '/orders/order-1/status', { key, body: { status } });
  const before = (await q('SELECT status FROM ondc_orders'))[0].status;
  const refused = await set('packed');
  assert.equal(refused.status, 409);
  assert.match(refused.message, /CottKart/);
  assert.equal((await q('SELECT status FROM ondc_orders'))[0].status, before);
  await q('UPDATE ondc_orders SET is_test = 1');
  assert.equal((await set('packed', OTHER)).status, 404);
  assert.equal((await set('packed')).status, 200);
  assert.equal((await q('SELECT status FROM ondc_orders'))[0].status, 'packed');
  assert.equal((await set('confirmed')).status, 409);
});

// ─── Webhooks and API key ────────────────────────────────────────────────────

test('tenant webhooks show their last delivery', { skip }, async () => {
  const { insertId } = await q("INSERT INTO webhooks (tenant_id, event, url, secret) VALUES (1, 'igm.raised', 'https://shop.example/hook', 'hook-secret')");
  await q("INSERT INTO webhook_logs (tenant_id, webhook_id, event, status, response_code) VALUES (1, ?, 'igm.raised', 'success', 200), (1, ?, 'igm.raised', 'failed', 500)", [insertId, insertId]);
  const { data: [hook], text } = await api('GET', '/webhooks');
  assert.deepEqual([hook.last_status, hook.last_response_code, !!hook.last_triggered_at], ['failed', 500, true]);
  assert.ok(!text.includes('hook-secret'));
  assert.deepEqual((await api('GET', '/webhooks', { key: OTHER })).data, []);
});

test('a replaced API key: new one shown once and stored as hash, old one stops, others stay, only one of two clicks wins', { skip }, async () => {
  await addKey(1, 'ck_live_temporary', { name: 'Temp', expires_at: '2030-01-01 00:00:00' });
  const answers = await Promise.all([1, 2].map(() => api('POST', '/tenant/api-key', { key: 'ck_live_temporary' })));
  assert.equal(answers.filter(a => a.status === 201).length, 1);
  const { api_key } = answers.find(a => a.status === 201).data;
  assert.match(api_key, /^ck_live_[0-9a-f]{48}$/);
  const rows = await q("SELECT * FROM api_keys WHERE name = 'Temp' ORDER BY id");
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[1].tenant_id, rows[1].key_hash, rows[1].key_value, rows[1].is_active, rows[1].expires_at.getFullYear()], [1, hashApiKey(api_key), null, 1, 2030]);
  assert.ok(!JSON.stringify(rows).includes(api_key));
  assert.equal((await api('GET', '/tenant/info', { key: 'ck_live_temporary' })).status, 401);
  const info = await api('GET', '/tenant/info', { key: api_key });
  assert.deepEqual([info.status, info.data.slug, info.text.includes(api_key)], [200, 't', false]);
  assert.equal((await api('GET', '/tenant/info')).status, 200);
  assert.equal((await api('GET', '/tenant/info', { key: OTHER })).data.slug, 'other');
});
