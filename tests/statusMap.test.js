const { skip } = require('./helpers/testDb');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { toStatus, canMove } = require('../src/services/ondc/statusMap');
const h = require('./helpers/ondcApp');
const { updateOrderStatus } = require('../src/services/ondc/order.service');

before(async () => { if (!skip) await h.seed(); });
after(() => h.pool.end());

test('every spelling maps to one stored value, unknown ones to null', () => {
  for (const [input, want] of [['Cancelled', 'cancelled'], ['Order-picked-up', 'shipped'], ['Pending', 'confirmed'],
    ['payment-confirmed', 'confirmed'], ['Out for delivery', 'out_for_delivery'], ['returned', 'rto_initiated'],
    ['ready_to_ship', 'packed'], ['on_hold', 'created'], ['Created', 'created'], ['banana', null], ['constructor', null], [undefined, null]]) {
    assert.equal(toStatus(input), want, String(input));
  }
});

test('orders only move forward', () => {
  for (const [from, to, want] of [
    ['created', 'confirmed', true], ['created', 'packed', true], ['created', 'cancelled', true], ['confirmed', 'created', false],
    ['confirmed', 'packed', true], ['confirmed', 'delivered', true], ['shipped', 'packed', false], ['packed', 'packed', false],
    ['out_for_delivery', 'delivery_failed', true], ['delivery_failed', 'out_for_delivery', true], ['delivery_failed', 'delivered', true],
    ['agent_assigned', 'cancelled', true], ['shipped', 'cancelled', false], ['shipped', 'rto_initiated', true], ['confirmed', 'rto_initiated', false],
    ['delivered', 'cancelled', false], ['delivered', 'rto_initiated', false], ['cancelled', 'confirmed', false],
    ['rto_initiated', 'rto_delivered', true], ['cancelled', 'rto_delivered', false],
  ]) assert.equal(canMove(from, to), want, `${from} → ${to}`);
});

test('updateOrderStatus writes the time and one event, and refuses going back', { skip }, async () => {
  await h.pool.query("INSERT INTO ondc_orders (tenant_id, ondc_order_id, status) VALUES (1, 'o1', 'confirmed')");
  const results = await Promise.all([updateOrderStatus('o1', 'Order-delivered', { source: 'cottkart' }), updateOrderStatus('o1', 'delivered')]);
  assert.equal(results.filter(r => r.changed).length, 1); // two at once: only one wins
  assert.equal((await updateOrderStatus('o1', 'packed')).changed, false);
  assert.equal((await updateOrderStatus('o1', 'packed', { tenantId: 2 })).found, false);
  const [[row]] = await h.pool.query("SELECT status, delivered_at FROM ondc_orders WHERE ondc_order_id = 'o1'");
  assert.equal(row.status, 'delivered');
  assert.ok(row.delivered_at);
  const [events] = await h.pool.query("SELECT from_status, to_status FROM ondc_order_events WHERE ondc_order_id = 'o1'");
  assert.deepEqual(events.map(e => [e.from_status, e.to_status]), [['confirmed', 'delivered']]);
  await assert.rejects(updateOrderStatus('o1', 'banana'), /Unknown order status/);
});
