const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('crypto');
const { createIgm2Workflow } = require('../src/services/ondc/igm2Workflow');
const { buildIgmOrderUpdate } = require('../src/services/ondc/igmOrderUpdate');
const { isMerchantRto } = require('../src/services/ondc/workflowPolicy');
const reference = require('./fixtures/workbench-flows.json');
const fs = require('fs');
const vm = require('vm');
const { createHash } = require('crypto');

function harness(profile = 'igm') {
  const sent = [], tasks = [], closed = [], persisted = [];
  let failNext = false;
  const tenant = { id: 1, subscriber_id: 'seller.example' };
  const context = { transaction_id: 'txn-1', message_id: 'msg-open', bap_uri: 'https://buyer.example' };
  const issue = { id: 'issue-1', status: 'OPEN', source_id: 'CUST1', complainant_id: 'NP1', created_at: new Date().toISOString(),
    actors: [{ id: 'NP2', type: 'COUNTERPARTY_NP' }],
    refs: [{ ref_type: 'ORDER', ref_id: 'order-1' }, { ref_type: 'ITEM', ref_id: 'item-1' }],
    actions: [{ id: 'open', descriptor: { code: 'OPEN' } }], last_action_id: 'open' };
  const workflow = createIgm2Workflow({
    send: async (uri, api, ctx, msg) => {
      sent.push(structuredClone({ api, context: { ...ctx, action: api }, message: msg }));
      if (failNext) { failNext = false; return { message: { ack: { status: 'NACK' } } }; }
      return { message: { ack: { status: 'ACK' } } };
    },
    persist: async (s, status) => persisted.push(status),
    onClose: async s => closed.push(s.selected.descriptor.code),
    schedule: fn => tasks.push(fn),
    getRefundAmount: () => 125,
  });
  const tick = async () => { const fn = tasks.shift(); assert.ok(fn, 'pending callback'); await fn(); };
  const state = () => workflow.get(context, tenant, issue.id);
  const event = async (code, extra = {}) => {
    const current = state();
    const id = randomUUID();
    const next = { ...issue, status: code === 'CLOSED' ? 'CLOSED' : 'PROCESSING',
      actions: [...current.actions, { id, descriptor: { code }, ...extra }], last_action_id: id };
    const ctx = { ...context, message_id: randomUUID() };
    await workflow.handle(next, ctx, tenant, profile);
    return { next, ctx };
  };
  const open = () => workflow.handle(issue, context, tenant, profile);
  const codes = () => sent.map(p => p.message.issue.actions.at(-1).descriptor.code);
  return { workflow, sent, tasks, closed, persisted, tenant, context, issue, open, event, tick, state, codes,
    failNext: () => { failNext = true; } };
}

test('standard IGM: info acknowledgement, separate proposal, acceptance, closure', async () => {
  const h = harness();
  await h.open(); await h.tick();
  assert.equal(h.state().state, 'AWAITING_INFO');
  await h.event('INFO_PROVIDED');
  assert.deepEqual(h.codes(), ['PROCESSING', 'NEED-MORE-INFO', 'PROCESSING']);
  assert.equal(h.sent.at(-1).context.message_id, h.state().context.message_id);
  await h.tick();
  assert.equal(h.state().state, 'AWAITING_DECISION');
  assert.deepEqual(h.state().resolutions.map(r => r.descriptor.code), ['PARENT', 'NO-ACTION', 'REFUND']);
  assert.notEqual(h.sent.at(-1).context.message_id, h.state().context.message_id);
  assert.deepEqual(h.closed, []);
  const selected = h.state().resolutions.find(r => r.descriptor.code === 'REFUND');
  await h.event('RESOLUTION_ACCEPTED', { ref_id: selected.id });
  assert.equal(h.state().state, 'AWAITING_CLOSE');
  await h.event('CLOSED');
  assert.deepEqual(h.closed, ['REFUND']);
  assert.equal(h.state().state, 'CLOSED');
  assert.deepEqual(h.codes(), ['PROCESSING', 'NEED-MORE-INFO', 'PROCESSING', 'RESOLUTION_PROPOSED', 'RESOLVED']);
  const ids = h.state().actions.map(a => a.id);
  assert.equal(new Set(ids).size, ids.length, 'action history is deduplicated');
});

test('No-Action: the certified flow asks for information first, closes once', async () => {
  const h = harness('igm-no-action');
  await h.open(); await h.tick();
  await h.event('INFO_PROVIDED'); await h.tick();
  assert.deepEqual(h.codes(), ['PROCESSING', 'NEED-MORE-INFO', 'PROCESSING', 'RESOLUTION_PROPOSED']);
  const selected = h.state().resolutions.find(r => r.descriptor.code === 'NO-ACTION');
  await h.event('RESOLUTION_ACCEPTED', { ref_id: selected.id });
  const { next, ctx } = await h.event('CLOSED');
  await h.workflow.handle(next, ctx, h.tenant);
  assert.deepEqual(h.closed, ['NO_ACTION']);
  assert.equal(h.tasks.length, 0);
});

test('rejection and escalation produce distinct proposals without restarting the info flow', async () => {
  const h = harness('igm-rejection');
  await h.open(); await h.tick();
  await h.event('RESOLUTION_REJECTED'); await h.tick();
  await h.event('ESCALATED'); await h.tick();
  assert.deepEqual(h.codes(), ['PROCESSING', 'NEED-MORE-INFO', 'PROCESSING',
    'RESOLUTION_PROPOSED', 'PROCESSING', 'RESOLUTION_PROPOSED']);
  const selected = h.state().resolutions.find(r => r.descriptor.code === 'REFUND');
  await h.event('RESOLUTION_ACCEPTED', { ref_id: selected.id });
  await h.event('CLOSED');
  assert.deepEqual(h.closed, ['REFUND']);
});

test('concurrent duplicates do not multiply callbacks or timers', async () => {
  const h = harness();
  await Promise.all([h.open(), h.open(), h.open()]);
  assert.equal(h.sent.length, 1); assert.equal(h.tasks.length, 1);
  await h.tick();
  const { next, ctx } = await h.event('INFO_PROVIDED');
  await Promise.all([h.workflow.handle(next, ctx, h.tenant), h.workflow.handle(next, ctx, h.tenant)]);
  assert.equal(h.tasks.length, 1);
  await h.tick(); assert.equal(h.sent.length, 4);
});

test('early acceptance and early closure do not advance or corrupt state', async () => {
  const h = harness('igm-no-action');
  await h.open();
  const before = structuredClone(h.state());
  await assert.rejects(h.event('RESOLUTION_ACCEPTED', { ref_id: 'unknown' }));
  await assert.rejects(h.event('CLOSED'));
  assert.deepEqual(h.state(), before);
  assert.deepEqual(h.closed, []);
});

test('same issue ID in separate tenant/transaction has isolated sequencing', async () => {
  const h = harness(); await h.open();
  const context = { ...h.context, transaction_id: 'txn-2' };
  await h.workflow.handle(h.issue, context, { ...h.tenant, id: 2 }, 'igm-no-action');
  await h.tick();
  assert.equal(h.state().state, 'AWAITING_INFO');
  assert.equal(h.workflow.get(context, { id: 2 }, h.issue.id).state, 'PROCESSING');
  await h.tick();
  assert.equal(h.workflow.get(context, { id: 2 }, h.issue.id).state, 'AWAITING_INFO');
});

test('IGM proposal is not considered closed by a status poll', async () => {
  const h = harness('igm-no-action'); await h.open(); await h.tick();
  await h.event('INFO_PROVIDED'); await h.tick();
  await h.workflow.status({ ...h.context, message_id: 'poll' }, h.tenant, h.issue.id);
  assert.equal(h.sent.at(-1).api, 'on_issue_status');
  assert.equal(h.state().state, 'AWAITING_DECISION');
  assert.deepEqual(h.closed, []);
});

test('NACK rolls back state; a retried request can proceed without duplicate actions', async () => {
  const h = harness(); h.failNext();
  await assert.rejects(h.open(), /not acknowledged/);
  assert.equal(h.state(), undefined);
  await h.open(); await h.tick();
  await h.event('INFO_PROVIDED'); h.failNext();
  await h.tick(); // proposal NACK schedules a bounded retry
  assert.equal(h.state().state, 'PROPOSING');
  await h.tick();
  assert.equal(h.state().state, 'AWAITING_DECISION');
  assert.equal(h.state().actions.filter(a => a.descriptor.code === 'RESOLUTION_PROPOSED').length, 1);
});

const sourceFile = '.workbench-spec-reference/config/flows/GROCERY/Order_to_confirm_to_fulfillment__Prepaid_with_IGM_v-2.0.0.yaml';
test('generated IGM callbacks pass the pinned official Workbench step validators', {
  skip: !fs.existsSync(sourceFile) && 'Optional official reference checkout is unavailable',
}, async () => {
  const h = harness(); await h.open(); await h.tick();
  await h.event('INFO_PROVIDED'); await h.tick();
  await h.event('RESOLUTION_ACCEPTED', { ref_id: h.state().resolutions[1].id });
  const blocks = fs.readFileSync(sourceFile, 'utf8').split(/^  - api: /m).slice(1);
  const stepIds = ['on_issue_processing', 'on_issue_need_more_info', 'on_issue_provided', 'on_issue_resolution', 'on_issue_resolved'];
  for (const [index, stepId] of stepIds.entries()) {
    const block = blocks.find(b => b.match(/^    action_id: (.+)/m)[1].trim() === stepId);
    const source = Buffer.from(block.match(/^      validate: (\S+)/m)[1], 'base64').toString('utf8');
    const step = reference.flows['Order_to_confirm_to_fulfillment__Prepaid_with_IGM_v-2.0.0'].find(s => s.action === stepId);
    assert.equal(createHash('sha256').update(source).digest('hex'), step.validatorSha256);
    const result = vm.runInNewContext(`${source}\nvalidate(payload, session)`, {
      payload: h.sent[index], session: { transactionId: 'txn-1', order_id: 'order-1', item_ids: ['item-1'] },
    }, { timeout: 1000 });
    assert.equal(result.valid, true, `${stepId}: ${result.description}`);
  }
});

test('RTO and part-cancellation require explicit merchant profile', () => {
  for (const workflowProfile of ['prepaid', 'igm', 'igm-no-action', 'igm-rejection']) {
    assert.equal(isMerchantRto({ workflowProfile }), false);
  }
  assert.equal(isMerchantRto({ workflowProfile: 'merchant-rto' }), true);
});

test('official scenario snapshot distinguishes required callbacks across IGM variants', () => {
  const flows = reference.flows;
  const flow = flows['Order_to_confirm_to_fulfillment__Prepaid_with_IGM_v-2.0.0'];
  assert.equal(flow[18].action, 'on_issue_provided');
  assert.equal(flow[19].action, 'on_issue_resolution');
  assert.equal(flow[19].unsolicited, true);
  for (const name of ['No_Action', 'Rejection']) {
    const variant = flows[`Order_to_confirm_to_fulfillment__Prepaid_with_IGM_${name}_v-2.0.0`];
    assert.equal(variant.some(s => s.action === 'on_issue_need_more_info'), false);
  }
});

test('IGM refund/replacement updates preserve unrelated items and correlate the issue', () => {
  const issue = { id: 'issue-1', complainant_id: 'buyer', refs: [{ ref_type: 'ITEM', ref_id: 'item-1' }] };
  const order = { items: [{ id: 'item-1', quantity: { count: 1 } }, { id: 'item-2', quantity: { count: 2 } }],
    fulfillments: [{ id: 'f1', type: 'Delivery' }], quote: { price: { value: '400.00' }, breakup: [
      { '@ondc/org/title_type': 'item', '@ondc/org/item_id': 'item-1', price: { value: '125.00' }, item: { price: { value: '125.00' } } },
    ] } };
  const refund = buildIgmOrderUpdate(issue, order, { descriptor: { code: 'REFUND' } });
  assert.equal(refund.quote.price.value, '275.00');
  assert.deepEqual(refund.items[1], order.items[1]);
  assert.equal(refund.fulfillments[1].tags.find(t => t.code === 'igm_request').list[0].value, issue.id);
  const replacement = buildIgmOrderUpdate(issue, order, { descriptor: { code: 'REPLACEMENT' } });
  assert.equal(replacement.quote.price.value, '400.00');
  assert.equal(order.items.length, 2, 'original order is unchanged');

  // Live: CottKart's amount and reason, no replacement
  const build = (selected, about = issue) => buildIgmOrderUpdate(about, order, selected, { live: true });
  const agreed = build({ descriptor: { code: 'REFUND' }, amount: '50.00', reason: 'half was broken' });
  assert.equal(agreed.quote.price.value, '350.00');
  const tags = agreed.fulfillments[1].tags[0].list;
  assert.equal(tags.find(t => t.code === 'reason_desc').value, 'half was broken');
  assert.equal(tags.some(t => t.code === 'reason_id'), false, 'no reason code is made up');
  assert.throws(() => build({ descriptor: { code: 'REPLACEMENT' } }), /Unsupported/);
  assert.throws(() => build({ descriptor: { code: 'REFUND' } }), /more than the item/);
  assert.throws(() => build({ descriptor: { code: 'REFUND' }, amount: '125.01' }), /more than the item/);
  assert.throws(() => build({ descriptor: { code: 'REFUND' }, amount: '50.00' }, { id: 'x', refs: [] }), /does not match/);
});
