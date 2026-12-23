const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('fs');
const path = require('path');
const { createRequire } = require('node:module');
const { randomUUID } = require('crypto');
const { createIgm2Workflow } = require('../src/services/ondc/igm2Workflow');

// Exercise the real controller with virtual time and fake external boundaries.
// No server, database, credentials, or external network requests are started.
function harness({ bapId = 'workbench.ondc.tech', env = {} } = {}) {
  const filename = path.resolve('src/controllers/ondc.controller.js');
  const nativeRequire = createRequire(filename);
  const timers = [], immediate = [], sent = [], errors = [];
  let time = 0, saved = 0, stored = null, liveUpdates = 0;
  const tenant = { id: 1, subscriber_id: 'seller.example', subscriber_url: 'https://seller.example' };
  const vendor = { id: 1, status: 'active', business_name: 'Store', gps: '13,80', pincode: '600001' };
  const quote = { price: { currency: 'INR', value: '225.00' }, breakup: [
    { '@ondc/org/title_type': 'item', '@ondc/org/item_id': 'item-1',
      price: { currency: 'INR', value: '125.00' }, item: { price: { currency: 'INR', value: '125.00' } } },
    { '@ondc/org/title_type': 'delivery', '@ondc/org/item_id': 'f1', price: { currency: 'INR', value: '100.00' } },
  ] };
  const schedule = (fn, ms = 0) => timers.push({ fn, at: time + ms });
  const mocks = {
    '../config/database': { pool: { query: async () => [[vendor]] } },
    './order.controller': { saveONDCOrder: async () => saved++ },
    '../utils/logger': { info() {}, warn() {}, error: (...args) => errors.push(args) },
    axios: { post: async (url, payload) => {
      sent.push(structuredClone({ api: payload.context.action, context: payload.context, message: payload.message }));
      return { data: { message: { ack: { status: 'ACK' } } } };
    } },
    uuid: { v4: randomUUID },
    // /confirm and the calls before it is settled are tested in confirmFlow.test.js
    '../services/ondc/liveHandlers': { createLiveHandlers: () => ({ liveVendor: v => v, answeredEarly: async () => false,
      currentItems: row => row.raw_payload.message.order.items, update: async () => { liveUpdates++; } }) },
    '../utils/response': { ack: async () => {}, nack: () => {} },
    '../utils/crypto': {},
    '../services/ondc/logPublisher.service': { pushTxnLog: async () => {} },
    '../services/logistics/lsp.service': { searchLogistics: async () => ({}) },
    './logistics.controller': { logisticsOrderCache: new Map(), startLogisticsFlow: async () => {},
      markRetailOrderCancelled() {}, cancelLogisticsOrder: async () => {} },
    '../services/ondc/order.service': {
      getTenantByBppId: async () => tenant,
      resolveOndcConfig: config => config,
      buildQuote: async () => ({ quote: structuredClone(quote), outOfStockItems: [], unknownItems: [] }),
      sendCallback: async (uri, api, context, message) => {
        sent.push(structuredClone({ api, context: { ...context, action: api }, message }));
        return { message: { ack: { status: 'ACK' } } };
      },
      updateOrderStatus: async () => ({}),
      findOrder: async () => stored,
      saveConfirmation: async () => {},
    },
    '../services/ondc/igm2Workflow': {
      createIgm2Workflow: options => createIgm2Workflow({ ...options, schedule }),
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports,
    require: name => mocks[name] || nativeRequire(name),
    __dirname: path.dirname(filename), process: { env },
    Buffer, console, structuredClone, setImmediate: fn => immediate.push(fn), setTimeout: schedule,
  }, { filename });
  const context = { domain: 'ONDC:RET10', core_version: '1.2.0', country: 'IND', city: 'std:044',
    bap_id: bapId, bap_uri: 'https://buyer.example', bpp_id: 'seller.example',
    transaction_id: 'txn-1', message_id: 'confirm-1' };
  const order = { id: 'order-1', provider: { id: 'V001' }, items: [{ id: 'item-1', quantity: { count: 1 } }],
    fulfillments: [{ id: 'f1', type: 'Delivery' }], quote, payment: { type: 'ON-ORDER' } };
  const req = (message, ctx = context) => ({ body: { context: ctx, message } });
  const res = { status() { return this; }, json(value) { this.body = value; return this; } };
  const flushImmediate = async () => { while (immediate.length) await immediate.shift()(); };
  const drain = async () => {
    for (let count = 0; timers.length && count < 100; count++) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift(); time = next.at; await next.fn();
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(timers.length, 0);
  };
  const confirm = async () => { await module.exports.handleConfirm(req({ order }), res); await flushImmediate(); };
  // A live order that is already confirmed, as the database has it
  const store = () => { stored = { vendor, row: { tenant_id: 1, bap_id: bapId, is_test: 0, status: 'confirmed', confirm_state: 'accepted',
    raw_payload: { context, message: { order } }, on_confirm: { order: { quote, payment: order.payment, tags: [] } } } }; };
  return { controller: module.exports, sent, errors, confirm, store, drain, context, order, req, res, counts: () => ({ saved }), liveUpdates: () => liveUpdates };
}

test('real confirmation controller sends fulfillment without unrelated cancellation/update', async () => {
  const h = harness(); await h.confirm(); await h.drain();
  assert.deepEqual(h.sent.map(p => p.api), ['on_confirm', ...Array(6).fill('on_status')]);
  assert.deepEqual(h.sent.slice(1).map(p => p.message.order.fulfillments[0].state.descriptor.code),
    ['Pending', 'Packed', 'Agent-assigned', 'Order-picked-up', 'Out-for-delivery', 'Order-delivered']);
  assert.deepEqual(h.errors, []);
});

test('duplicate confirmation replays confirmation without a duplicate order or timer chain', async () => {
  const h = harness(); await h.confirm(); await h.confirm(); await h.drain();
  assert.equal(h.sent.filter(p => p.api === 'on_confirm').length, 2);
  assert.equal(h.sent.filter(p => p.api === 'on_status').length, 6);
  assert.deepEqual(h.counts(), { saved: 1 });
});

test('IGM 1.0 still responds with on_issue then unsolicited on_issue_status', async () => {
  const h = harness();
  await h.controller.handleIssue(h.req({ issue: { id: 'legacy', status: 'OPEN',
    order_details: { id: 'order-1' }, description: { short_desc: 'Quality' } } }), h.res);
  await h.drain();
  assert.deepEqual(h.sent.map(p => p.api), ['on_issue', 'on_issue_status']);
  assert.deepEqual(h.errors, []);
});

test('workflow selection is tenant scoped and validates the profile', async () => {
  const h = harness(); await h.confirm();
  const request = { tenant: { id: 2 }, params: { order_id: 'order-1' }, body: { flow: 'igm-no-action' } };
  h.controller.setWorkflowProfile(request, h.res);
  assert.equal(h.res.body.error, 'Order not found in this session');
  request.tenant.id = 1;
  h.controller.setWorkflowProfile(request, h.res);
  assert.equal(h.res.body.flow, 'igm-no-action');
});

test('merchant RTO remains available explicitly and does not report delivery before cancellation', async () => {
  const h = harness(); await h.confirm();
  h.controller.setWorkflowProfile({ tenant: { id: 1 }, params: { order_id: 'order-1' },
    body: { flow: 'merchant-rto' } }, h.res);
  await h.drain();
  assert.equal(h.sent.some(p => p.api === 'on_update'), true);
  assert.equal(h.sent.filter(p => p.api === 'on_cancel').length, 1);
  const statuses = h.sent.filter(p => p.api === 'on_status');
  assert.equal(statuses.some(p => p.message.order.fulfillments.some(f => f.state?.descriptor?.code === 'Order-delivered')), false);
  assert.equal(statuses.at(-1).message.order.fulfillments.some(f => f.state?.descriptor?.code === 'RTO-Delivered'), true);
  assert.deepEqual(h.errors, []);
});

test('buyer cancellation stops the pending fulfillment chain and preserves the precancel state', async () => {
  const h = harness(); await h.confirm();
  await h.controller.handleCancel(h.req({ order_id: 'order-1', cancellation_reason_id: '001' }), h.res);
  await h.drain();
  assert.deepEqual(h.sent.map(p => p.api), ['on_confirm', 'on_cancel']);
  const tags = h.sent.at(-1).message.order.fulfillments[0].tags;
  const state = tags.find(t => t.code === 'precancel_state').list.find(t => t.code === 'fulfillment_state').value;
  assert.equal(state, 'Pending');
  assert.deepEqual(h.errors, []);
});

for (const profile of ['igm', 'igm-no-action', 'igm-rejection']) {
  test(`real controller completes ${profile} without cancellation leaking into IGM`, async () => {
    const h = harness(); await h.confirm();
    h.controller.setWorkflowProfile({ tenant: { id: 1 }, params: { order_id: 'order-1' },
      body: { flow: profile } }, h.res);
    await h.drain();
    let issue = { id: 'issue-1', status: 'OPEN', source_id: 'CUST1', complainant_id: 'NP1',
      refs: [{ ref_type: 'ORDER', ref_id: 'order-1' }, { ref_type: 'ITEM', ref_id: 'item-1' }],
      actors: [{ id: 'NP2', type: 'COUNTERPARTY_NP' }],
      actions: [{ id: 'open', descriptor: { code: 'OPEN' } }], last_action_id: 'open' };
    const event = async (code, extra = {}) => {
      const latest = h.sent.filter(p => p.api === 'on_issue').at(-1)?.message.issue || issue;
      const id = randomUUID();
      issue = { ...latest, status: code === 'CLOSED' ? 'CLOSED' : code === 'OPEN' ? 'OPEN' : 'PROCESSING',
        actions: code === 'OPEN' ? issue.actions : [...latest.actions, { id, descriptor: { code }, ...extra }],
        last_action_id: code === 'OPEN' ? 'open' : id };
      await h.controller.handleIssue(h.req({ issue }, { ...h.context, message_id: randomUUID() }), h.res);
      await h.drain();
    };
    await event('OPEN');
    if (profile !== 'igm-rejection') await event('INFO_PROVIDED');
    if (profile === 'igm-rejection') { await event('RESOLUTION_REJECTED'); await event('ESCALATED'); }
    const proposal = h.sent.filter(p => p.api === 'on_issue').at(-1).message.issue;
    const code = profile === 'igm-no-action' ? 'NO-ACTION' : 'REFUND';
    await event('RESOLUTION_ACCEPTED', { ref_id: proposal.resolutions.find(r => r.descriptor.code === code).id });
    await event('CLOSED');
    assert.equal(h.sent.some(p => p.api === 'on_cancel'), false);
    assert.equal(h.sent.at(-1).api, 'on_update'); // also for No-Action, once options were proposed
    if (profile !== 'igm-no-action') {
      assert.equal(h.sent.at(-1).message.order.fulfillments.some(f =>
        f.tags?.some(t => t.code === 'igm_request')), true);
    }
    assert.deepEqual(h.errors, []);
  });
}

// ─── Live buyer apps: nothing happens that a person or CottKart did not decide ───
const live = () => harness({ bapId: 'buyer.example' });

test('a live /update never reaches the certification code (see returns.test.js)', async () => {
  const h = live(); h.store();
  const fulfillments = [{ type: 'Return', id: 'r1', tags: [{ code: 'return_request', list: [{ code: 'item_id', value: 'item-1' }, { code: 'item_quantity', value: '1' }] }] }];
  await h.controller.handleUpdate(h.req({ update_target: 'item', order: { id: 'order-1', fulfillments } }), h.res);
  await h.drain();
  await h.controller.handleUpdate(h.req({ update_target: 'payment', order: { id: 'order-1' } }), h.res);
  await h.drain();
  assert.equal(h.liveUpdates(), 2);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.errors, []);
});

test('live recon: money figures are not agreed automatically', async () => {
  const h = live();
  await h.controller.handleRecon(h.req({ orders: [{ id: 'order-1' }] }), h.res);
  await h.drain();
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.errors, []);
});

test('certification buyer apps are recognised exactly', () => {
  const { isCertificationContext: cert } = require('../src/services/ondc/workflowPolicy');
  for (const id of ['workbench.ondc.tech', 'staging-automation.ondc.org', 'pramaan.ondc.org/beta/preprod/mock/buyer']) assert.equal(cert({ bap_id: id }), true, id);
  for (const id of ['', undefined, 'buyer.example', 'workbench.ondc.tech.evil.com', 'evil-pramaan.ondc.org']) assert.equal(cert({ bap_id: id }), false, id);
});
