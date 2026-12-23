const { skip } = require('./helpers/testDb');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, confirmLive } = require('./helpers/liveOrder');
const { findOrder } = require('../src/services/ondc/order.service');

let fake;
before(async () => {
  if (skip) return;
  fake = await startLive();
  await h.pool.query("INSERT INTO tenants (id, name, slug, status) VALUES (2, 'U', 'u', 'active')");
  await h.pool.query(`INSERT INTO tenant_ondc_config (tenant_id, subscriber_id, subscriber_url, unique_key_id, signing_public_key, signing_private_key,
    encryption_public_key, encryption_private_key, is_active) VALUES (2, 'other.example', 'https://other.example', 'k1', '', '', '', '', 1)`);
});
after(async () => { await fake?.close(); await h.pool.end(); });

test('an unknown seller id does not reach the first of several tenants', { skip }, async () => {
  const { getTenantByBppId } = require('../src/services/ondc/order.service');
  assert.equal((await getTenantByBppId('other.example')).id, 2);
  assert.equal(await getTenantByBppId('nobody.example'), null);
});

test('an order of one tenant cannot be read or cancelled through another tenant', { skip }, async () => {
  const app = h.startApp();
  await confirmLive(app);
  await h.settle();
  h.reset();
  const cancel = { order_id: 'order-1', cancellation_reason_id: '001' };
  for (const [handler, message] of [[app.handleStatus, { order_id: 'order-1' }], [app.handleTrack, { order_id: 'order-1' }], [app.handleCancel, cancel]]) {
    const answer = await h.call(handler, message, h.context({ bpp_id: 'other.example' }));
    assert.deepEqual([answer.message.ack.status, answer.message.error.code], ['NACK', '30018']);
  }
  assert.equal(h.sent.length, 0);
  assert.equal((await findOrder('order-1', 1)).row.status, 'confirmed');
  assert.equal(await findOrder('order-1', 2), null);
  assert.equal((await h.call(app.handleCancel, cancel)).message.ack.status, 'ACK');
  assert.equal((await findOrder('order-1')).row.status, 'cancelled');
});
