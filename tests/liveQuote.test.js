const { skip } = require('./helpers/testDb');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/ondcApp');
const { startLive, clean, liveOrder, calls } = require('./helpers/liveOrder');

let app, fake;
before(async () => { if (!skip) { fake = await startLive(); app = h.startApp(); } });
beforeEach(async () => { if (!skip) await clean(fake); });
after(async () => { await fake?.close(); await h.pool.end(); });

const ask = async (handler, over) => {
  h.sent.length = 0;
  await h.call(app[handler], { order: liveOrder(over) });
  for (let i = 0; i < 30 && !h.sent.length; i++) await h.settle(); // CottKart gets 5 seconds
  assert.equal(h.sent.length, 1);
  return h.sent[0];
};
const select = over => ask('handleSelect', over);
const init = over => ask('handleInit', over);
const quoteAnswer = (over = {}) => ({ body: { quote_id: 'q1', serviceable: true, eta_minutes: 120, valid_until: Math.floor(Date.now() / 1000) + 900,
  items: [{ product_id: 5, variant_id: null, available_qty: 2, unit_price: 99.5, mrp: 120, tax_rate: 5, tax_amount: 0 }],
  delivery_charge: 30, delivery_tax: 5.4, packing_charge: 10, convenience_fee: 1, total: 245.4, ...over } });
const line = (quote, type) => quote.breakup.filter(b => b['@ondc/org/title_type'] === type);
// Runs fn with one column changed
const withColumn = async (table, column, value, fn) => {
  const where = ['vendors', 'tenants'].includes(table) ? 'id = 1' : 'tenant_id = 1';
  const [[{ old }]] = await h.pool.query(`SELECT ${column} AS old FROM ${table} WHERE ${where}`);
  await h.pool.query(`UPDATE ${table} SET ${column} = ? WHERE ${where}`, [value]);
  try { await fn(); } finally { await h.pool.query(`UPDATE ${table} SET ${column} = ? WHERE ${where}`, [old]); }
};

test("the quote is CottKart's, at /select and /init", { skip }, async () => {
  for (const asked of [select, init]) {
    fake.next('B1', quoteAnswer());
    const { error, message: { order: { quote, fulfillments } } } = await asked();
    assert.equal(error, undefined);
    assert.equal(quote.price.value, '245.40');
    assert.deepEqual(line(quote, 'item').map(b => [b.price.value, b.item.price.value, b['@ondc/org/item_quantity'].count]), [['199.00', '99.50', 2]]);
    assert.deepEqual(line(quote, 'tax').map(b => b.price.value), ['0.00', '5.40']); // item prices include GST
    assert.deepEqual(['delivery', 'packing', 'misc'].map(t => line(quote, t)[0].price.value), ['30.00', '10.00', '1.00']);
    assert.equal(fulfillments[0]['@ondc/org/TAT'], 'PT180M'); // 120 on the road + 60 packing
  }
  assert.deepEqual(calls(fake, 'B1')[0].body, { ondc_transaction_id: 'txn-1', vendor_id: '5', items: [{ product_id: '5', variant_id: null, qty: 2 }],
    delivery: { pincode: '600001', gps: '13.08,80.27' }, payment_type: 'prepaid' });
});

test('a store switched off for ONDC takes no new order: 30001, CottKart not asked', { skip }, async () => {
  await withColumn('tenants', 'ondc_live', 0, async () => {
    for (const asked of [select, init]) assert.equal((await asked()).error.code, '30001');
  });
  assert.equal(calls(fake, 'B1').length, 0);
});

test('a total that is not the sum of its lines is never sent: 31001', { skip }, async () => {
  fake.next('B1', quoteAnswer({ total: 999 }));
  assert.equal((await init()).error.code, '31001');
});

test('address not served: 30009', { skip }, async () => {
  for (const asked of [select, init]) {
    fake.next('B1', quoteAnswer({ serviceable: false }));
    const { error, message } = await asked();
    assert.equal(error.code, '30009');
    if (asked === select) {
      assert.equal(message.order.fulfillments[0].state.descriptor.code, 'Non-serviceable');
      assert.equal(message.order.fulfillments[0]['@ondc/org/TAT'], '');
      assert.equal(line(message.order.quote, 'delivery').length, 0);
    }
  }
});

test('too little stock: 40002 with the item ids; /select shows what is left', { skip }, async () => {
  for (const asked of [select, init]) {
    fake.next('B1', quoteAnswer({ items: [{ ...quoteAnswer().body.items[0], available_qty: 1 }], total: 145.9 }));
    const { error, message } = await asked();
    assert.equal(error.code, '40002');
    assert.deepEqual(JSON.parse(error.message), [{ item_id: 'P5', error: '40002' }]);
    if (asked === select) {
      assert.equal(message.order.quote.price.value, '145.90');
      assert.equal(line(message.order.quote, 'item')[0].item.quantity.available.count, '1');
    }
  }
});

test('no certified sample values: without our tenant, or with delivery by the buyer app, the answer is an error only', { skip }, async () => {
  for (const asked of [select, init]) for (const type of ['Buyer-Delivery', 'Self-Pickup']) {
    const { error, message } = await asked({ fulfillments: [{ id: 'f1', type }] });
    assert.deepEqual([error?.code, message], ['40001', {}]);
  }
  process.env.ONDC_SIGNING_PRIVATE_KEY = 'x'; // the old setup without a tenant in the database
  await withColumn('tenant_ondc_config', 'is_active', 0, async () => {
    for (const asked of [select, init]) {
      const { error, message } = await asked();
      assert.deepEqual([error?.code, message], ['30001', {}]);
    }
  }).finally(() => { delete process.env.ONDC_SIGNING_PRIVATE_KEY; });
});

test('the price changed since /select: 40008 at /init; another cart is not a price change', { skip }, async () => {
  await select();
  const p5 = fake.products.find(p => p.id === 5);
  p5.price = 110;
  try {
    assert.equal((await init()).error.code, '40008');
    await select();
    assert.equal((await init()).error, undefined);
    assert.equal((await init({ items: [{ id: 'P5', quantity: { count: 1 } }] })).error, undefined);
  } finally { p5.price = 100; }
});

test('no answer in time: 31001, or our own prices only with QUOTE_FALLBACK_LOCAL=true', { skip }, async () => {
  fake.next('B1', { hang: true });
  assert.equal((await select()).error.code, '31001');
  process.env.QUOTE_FALLBACK_LOCAL = 'true';
  try {
    fake.next('B1', { status: 500 }); // not a timeout
    assert.equal((await select()).error.code, '31001');
    fake.next('B1', { hang: true });
    const { error, message } = await select();
    assert.equal(error, undefined);
    assert.equal(line(message.order.quote, 'item')[0].price.value, '200.00');
  } finally { delete process.env.QUOTE_FALLBACK_LOCAL; }
});

test("/on_init has the vendor's own tax numbers and the tenant's own bank", { skip }, async () => {
  const { order } = (await init()).message;
  const terms = order.tags.find(t => t.code === 'bpp_terms').list;
  assert.equal(terms.find(l => l.code === 'tax_number').value, '33ABCDE1234F1Z5');
  assert.equal(terms.find(l => l.code === 'provider_tax_number').value, 'ABCDE1234F');
  assert.deepEqual(order.payment['@ondc/org/settlement_details'], [{ settlement_counterparty: 'seller-app', settlement_phase: 'sale-amount',
    settlement_type: 'neft', beneficiary_name: 'Test', settlement_bank_account_no: '111', settlement_ifsc_code: 'TEST0000001', bank_name: 'Test Bank', branch_name: 'Main' }]);
  assert.equal(order.payment['@ondc/org/buyer_app_finder_fee_amount'], '3');
  assert.doesNotMatch(JSON.stringify(order), /AAACN0000A|ICIC0001234|1234567890|9999999999/);
});

test('what we do not have is an error, never a sample value', { skip }, async () => {
  const code = async () => (await init()).error?.code;
  await withColumn('vendors', 'gstin', null, async () => {
    assert.equal(await code(), '30017');
    assert.equal((await select()).error, undefined); // /on_select has no tax number
  });
  await withColumn('vendors', 'gps', null, async () => assert.equal((await select()).error.code, '30017'));
  await withColumn('tenant_ondc_config', 'settlement_bank_json_enc', null, async () => assert.equal(await code(), '31001'));
  await withColumn('tenant_ondc_config', 'cottkart_base_url', null, async () => assert.equal(await code(), '31001'));
  assert.equal(await code(), undefined);
});

test("the buyer app's finder fee is used, above the limit it is refused with 41001", { skip }, async () => {
  const fee = (type, amount) => ({ payment: { type: 'ON-ORDER', '@ondc/org/buyer_app_finder_fee_type': type, '@ondc/org/buyer_app_finder_fee_amount': amount } });
  assert.equal((await init(fee('percent', '2'))).message.order.payment['@ondc/org/buyer_app_finder_fee_amount'], '2');
  for (const [type, amount] of [['percent', '3.1'], ['percent', 'abc'], ['percent', '-1'], ['amount', '7.30'], ['other', '1']]) {
    assert.equal((await init(fee(type, amount))).error?.code, '41001', `${type} ${amount}`);
  }
  assert.equal((await init(fee('amount', '7.20'))).error, undefined); // 3% of 240
});

test('certification quotes do not ask CottKart', { skip }, async () => {
  const wb = h.context({ bap_id: 'workbench.ondc.tech', bap_uri: 'https://wb.example' });
  for (const handler of ['handleSelect', 'handleInit']) await h.call(app[handler], { order: liveOrder() }, wb);
  assert.ok(h.sent.length >= 2);
  assert.equal(fake.calls.length, 0);
});
