const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, confirmLive } = require('./helpers/liveOrder');

let app, fake;
before(async () => { if (!skip) { fake = await startLive(); app = h.startApp(); } });
beforeEach(async () => { if (!skip) await clean(fake); });
after(async () => { await fake?.close(); await h.pool.end(); });

test('/select uses the shop whose CottKart id was asked for, not the row with that number', { skip }, async () => {
  await h.call(app.handleSelect, { order: h.order() });
  assert.equal(h.sent[0].context.action, 'on_select');
  assert.equal(h.sent[0].error, undefined);
  assert.equal(h.sent[0].message.order.fulfillments[0]['@ondc/org/provider_name'], 'Shop Five');
});

const item = id => [{ id, quantity: { count: 1 } }];
for (const [name, over, code] of [
  ['unknown provider', { provider: { id: 'nope' } }, '30001'],
  ['provider id that only starts with a number', { provider: { id: '5abc' } }, '30001'],
  ['suspended provider', { provider: { id: '7' } }, '30001'],
  ['unknown item', { items: item('XX') }, '30004'],
  ["another shop's item", { items: item('P9') }, '30004'],
  ['item that was switched off', { items: item('OFF') }, '30004'],
]) {
  test(`${name} → ${code} at select, init and confirm`, { skip }, async () => {
    for (const handler of ['handleSelect', 'handleInit', 'handleConfirm']) {
      h.reset();
      const answer = await h.call(app[handler], { order: h.order(over) });
      if (handler === 'handleConfirm') { // checked before the ACK
        assert.equal(answer.message.error?.code, code, handler);
        assert.equal(h.sent.length, 0, handler);
        continue;
      }
      assert.equal(h.sent.length, 1, handler);
      assert.equal(h.sent[0].error?.code, code, handler);
    }
    assert.equal((await h.pool.query('SELECT id FROM ondc_orders'))[0].length, 0);
  });
}

test('sold out item → 40002 at init, instead of a quote without it', { skip }, async () => {
  await h.call(app.handleInit, { order: h.order({ items: item('P11') }) });
  assert.equal(h.sent[0].error.code, '40002');
  assert.deepEqual(JSON.parse(h.sent[0].error.message), [{ item_id: 'P11', error: '40002' }]);
});

test('a confirmed order is saved on the right vendor', { skip }, async () => {
  await confirmLive(app);
  const [[row]] = await h.pool.query('SELECT vendor_id FROM ondc_orders');
  assert.equal(row.vendor_id, 1);
});
