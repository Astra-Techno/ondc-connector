const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, confirmLive, orderRow, calls, moves } = require('./helpers/liveOrder');
const { updateOrderStatus } = require('../src/services/ondc/order.service');
const { runOpenOrderSweep } = require('../src/jobs/openOrderSweep.job');

let app, fake;
before(async () => { if (!skip) fake = await startLive(); });
beforeEach(async () => {
  if (skip) return;
  await clean(fake);
  app = h.startApp();
  await confirmLive(app);
  h.reset(); fake.calls.length = 0; moves.length = 0;
});
after(async () => { await fake?.close(); await h.pool.end(); });

const age = minutes => h.pool.query('UPDATE ondc_orders SET cottkart_synced_at = NOW() - INTERVAL ? MINUTE, updated_at = NOW() - INTERVAL ? MINUTE', [minutes, minutes]);
const b3 = (status, shipment = null, over = {}) => ({ body: { status, shipment, items: [], invoice_url: null, cancel: null, ...over } });
const status = async () => { h.sent.length = 0; assert.equal((await h.call(app.handleStatus, { order_id: 'order-1' })).message.ack.status, 'ACK'); return h.sent[0].message.order; };
const track = () => { h.sent.length = 0; return h.call(app.handleTrack, { order_id: 'order-1' }); };

test('/status answers from the database while it is fresh, and asks CottKart after 10 minutes', { skip }, async () => {
  await age(9);
  assert.equal((await status()).state, 'Accepted');
  assert.equal(fake.calls.length, 0);

  await age(11);
  fake.next('B3', b3('processing', { status: 'picked_up', awb: 'AWB1', tracking_url: 'https://track.example/AWB1' }, { invoice_url: 'https://cdn.example/inv.pdf' }));
  const order = await status();
  assert.deepEqual([order.state, order.fulfillments[0].state.descriptor.code], ['In-progress', 'Order-picked-up']);
  assert.deepEqual(order.documents, [{ url: 'https://cdn.example/inv.pdf', label: 'Invoice' }]);
  assert.equal(order.fulfillments[0].tags.find(t => t.code === 'tracking').list.find(l => l.code === 'url').value, 'https://track.example/AWB1');
  const row = await orderRow();
  assert.deepEqual([row.status, row.awb, row.tracking_url], ['shipped', 'AWB1', 'https://track.example/AWB1']);

  await status();
  assert.equal(calls(fake, 'B3').length, 1);
});

test('/status has the terms of on_confirm and no sample values', { skip }, async () => {
  const agreed = (await orderRow()).on_confirm.order;
  const order = await status();
  for (const field of ['quote', 'payment', 'tags']) assert.deepEqual(order[field], agreed[field], field);
  assert.equal(order.documents, undefined);
  assert.equal(order.fulfillments[0].start.instructions, undefined);
  assert.equal(order.fulfillments[0].tracking, false);
  assert.doesNotMatch(JSON.stringify(order), /AAACN0000A|ICIC0001234|1234567890|9999999999|CottKart Pvt Ltd/);
});

test('CottKart is down: /status still answers, from our own data', { skip }, async () => {
  await age(60);
  fake.next('B3', { status: 500 });
  assert.equal((await status()).state, 'Accepted');
});

test('a finished order is never asked for again', { skip }, async () => {
  await updateOrderStatus('order-1', 'delivered');
  await age(600);
  assert.equal((await status()).state, 'Completed');
  assert.equal(fake.calls.length, 0);
});

test('database down at /status and /track: NACK 31001 instead of silence', { skip }, async () => {
  const { query } = h.pool;
  h.pool.query = async () => { throw new Error('ECONNREFUSED'); };
  try {
    for (const handler of ['handleStatus', 'handleTrack']) assert.equal((await h.call(app[handler], { order_id: 'order-1' })).message.error.code, '31001');
  } finally { h.pool.query = query; }
});

test('/track: 40005 before there is a link, inactive before pickup, active with the courier position after', { skip }, async () => {
  fake.next('B4', { body: { tracking_url: null, status: 'pending' } });
  assert.equal((await track()).message.error.code, '40005');
  fake.next('B4', { status: 500 });
  assert.equal((await track()).message.error.code, '31001');

  fake.next('B4', { body: { tracking_url: 'https://track.example/1', status: 'pending', gps: '13.06,80.26' } });
  assert.equal((await track()).message.ack.status, 'ACK');
  assert.deepEqual(h.sent[0].message.tracking, { id: 'order-1', url: 'https://track.example/1', status: 'inactive' });
  assert.equal((await orderRow()).tracking_url, 'https://track.example/1');

  await updateOrderStatus('order-1', 'shipped');
  await track(); // fresh: no call, and no position that we would have to make up
  assert.deepEqual(h.sent[0].message.tracking, { id: 'order-1', url: 'https://track.example/1', status: 'active' });
  await age(11);
  fake.next('B4', { body: { tracking_url: 'https://track.example/1', status: 'picked_up', gps: { lat: 13.06, lng: 80.26 }, updated_at: 1796000000 } });
  await track();
  assert.equal(h.sent[0].message.tracking.location.gps, '13.06,80.26');
  assert.equal(h.sent[0].message.tracking.location.time.timestamp, new Date(1796000000000).toISOString());
});

// ─── openOrderSweep ───

test('the sweep asks for orders that were silent for 2 hours, and moves them', { skip }, async () => {
  await runOpenOrderSweep();
  assert.equal(fake.calls.length, 0);
  await age(121);
  fake.next('B3', b3('shipped', { status: 'in_transit', awb: 'A1' }, { invoice_url: 'https://cottkart.example/i.pdf' }));
  await runOpenOrderSweep();
  assert.deepEqual(moves.map(m => m.slice(0, 2)), [['order-1', 'in_transit']]);
  assert.equal((await orderRow()).status, 'in_transit');
  await runOpenOrderSweep();
  assert.equal(fake.calls.length, 1);
  const [[log]] = await h.pool.query("SELECT status, synced_items FROM sync_logs WHERE sync_type = 'order' ORDER BY id DESC LIMIT 1");
  assert.deepEqual([log.status, log.synced_items], ['success', 1]);
});

test('the sweep repeats a release that never reached CottKart', { skip }, async () => {
  fake.orders.get('order-1').status = 'on_hold';
  await h.pool.query("UPDATE ondc_orders SET status = 'created'");
  await age(121);
  await runOpenOrderSweep();
  await h.settle();
  assert.equal(calls(fake, 'B2a').length, 1);
  assert.equal(fake.orders.get('order-1').status, 'confirmed');
  assert.equal((await orderRow()).status, 'confirmed');
});

test('a cancel at CottKart reaches the buyer app with its reason', { skip }, async () => {
  await age(121);
  fake.next('B3', b3('cancelled', null, { cancel: { by: 'vendor', reason_code: '002' } }));
  await runOpenOrderSweep();
  assert.deepEqual(moves[0][2].cancel, { reason_code: '002', cancelled_by: 'seller.example' });
});

test('the sweep leaves certification, finished and waiting orders alone; one failure does not stop the rest', { skip }, async () => {
  await h.pool.query(`INSERT INTO ondc_orders (tenant_id, ondc_order_id, status, is_test, confirm_state, cottkart_order_id) VALUES
    (1, 'test', 'confirmed', 1, 'accepted', '1'), (1, 'done', 'delivered', 0, 'accepted', '2'), (1, 'waiting', 'created', 0, 'awaiting_ack', '3'),
    (1, 'gone', 'confirmed', 0, 'accepted', '404')`);
  await age(121);
  await runOpenOrderSweep();
  assert.deepEqual(calls(fake, 'B3').map(c => c.path.split('/').pop()).sort(), ['1000', '404']);
  assert.equal((await h.pool.query('SELECT id FROM ondc_orders'))[0].length, 5);
});

test('two sweeps at once ask once', { skip }, async () => {
  await age(121);
  await Promise.all([runOpenOrderSweep(), runOpenOrderSweep()]);
  assert.equal(calls(fake, 'B3').length, 1);
});

// ─── Seller details and ratings ───

const ENV = { SUPPORT_PHONE: '+91 90000 00001', SUPPORT_EMAIL: 'help@example.com', ONDC_CITY_CODE: 'std:044', INFO_GST_LEGAL_NAME: 'Legal', INFO_GST_ADDRESS: 'Addr',
  INFO_GST_NO: 'GST', INFO_PAN_NAME: 'Pan', INFO_PAN_NO: 'PANNO', INFO_DATE_OF_INCORP: '2021-02-03', INFO_SIGNATORY_NAME: 'Sign', INFO_SIGNATORY_ADDRESS: 'SAddr',
  INFO_BANK_ACCOUNT: '222', INFO_BANK_IFSC: 'IFSC', INFO_BANK_BENEFICIARY: 'Ben', INFO_BANK_NAME: 'Bank', INFO_BANK_BRANCH: 'Branch' };
const withEnv = async (env, fn) => {
  const old = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]));
  for (const k of Object.keys(ENV)) { if (env[k]) process.env[k] = env[k]; else delete process.env[k]; }
  try { await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

test('/info and /support send our real details', { skip }, () => withEnv(ENV, async () => {
  await h.call(app.handleSupport, { ref_id: 'order-1' });
  assert.deepEqual(h.sent[0].message.support, { ref_id: 'order-1', callback_phone: '+91 90000 00001', email: 'help@example.com' });
  await h.call(app.handleInfo, {});
  const { entity } = h.sent[1].message.info;
  assert.deepEqual([entity.gst.gst_no, entity.pan.pan_no, entity.bank_details.account_no, entity.mobile_no, entity.gst.city_code], ['GST', 'PANNO', '222', 9000000001, ['std:044']]);
}));

test('/info and /support without settings: an error, no made-up details', { skip }, async () => {
  await withEnv({}, async () => assert.equal((await h.call(app.handleSupport, { ref_id: 'x' })).message.error.code, '50004'));
  for (const missing of Object.keys(ENV).filter(k => k !== 'ONDC_CITY_CODE')) {
    await withEnv({ ...ENV, [missing]: undefined }, async () => assert.equal((await h.call(app.handleInfo, {})).message.error.code, '31001', missing));
  }
  assert.equal(h.sent.length, 0);
});

test('/rating is stored; rating again replaces it; a bad value is refused', { skip }, async () => {
  await h.pool.query('DELETE FROM ondc_ratings');
  const rate = value => h.call(app.handleRating, { rating_category: 'Order', id: 'order-1', value });
  assert.equal((await rate('4')).message.ack.status, 'ACK');
  assert.deepEqual([h.sent[0].context.action, h.sent[0].message], ['on_rating', {}]); // no link to a form we don't have
  await rate('2'); await rate('2');
  const [rows] = await h.pool.query('SELECT rating_category, rated_id, value, bap_id FROM ondc_ratings');
  assert.deepEqual(rows.map(r => ({ ...r, value: Number(r.value) })), [{ rating_category: 'Order', rated_id: 'order-1', value: 2, bap_id: 'buyer.example' }]);
  for (const bad of ['6', '-1', 'good', '', undefined]) assert.equal((await rate(bad)).message.error.code, '30015', String(bad));
});
