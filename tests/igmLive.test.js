// Live complaints: CottKart decides every step (docs/CONNECTOR_TASK_PLAN.md P2-2)
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { skip } = require('./helpers/testDb');
const { startLive, clean, confirmLive, calls } = require('./helpers/liveOrder');
const h = require('./helpers/ondcApp');
const { handlerFor } = require('../src/services/cottkart/events');
const { runOutbox } = require('../src/services/cottkart/outbox');
const { tellListeners } = require('../src/services/ondc/refunds');
const { settleOrder } = require('../src/services/settlement.service');
const { updateOrderStatus } = require('../src/services/ondc/order.service');
require('../src/services/cottkart/handlers/order');
const { getIssues, getIssue, getRawPayload, updateIssue } = require('../src/controllers/igm.controller');

const ENV = { SUPPORT_PHONE: '8000000001', SUPPORT_EMAIL: 'help@shop.example', GRO_PHONE: '8000000002', GRO_EMAIL: 'gro@shop.example' };
let fake, app;
const timers = [];
const realSetTimeout = global.setTimeout;

before(async () => { if (!skip) fake = await startLive(); });
after(async () => { global.setTimeout = realSetTimeout; if (fake) await fake.close(); await h.pool.end(); });
beforeEach(async () => {
  if (skip) return;
  await clean(fake);
  await h.pool.query('DELETE FROM issue_grievances');
  await h.pool.query('DELETE FROM ondc_refunds');
  await h.pool.query('DELETE FROM settlements');
  Object.assign(process.env, ENV);
  app = restart();
  await confirmLive(app);
  h.reset(); fake.calls.length = 0; timers.length = 0;
  global.setTimeout = (fn, ms, ...rest) => {
    if (/igm2Workflow|liveIgm/.test(new Error().stack)) timers.push(ms);
    return realSetTimeout(fn, ms, ...rest);
  };
});

// The complaint code starts with nothing in memory, like the controllers do
function restart() {
  for (const file of ['services/ondc/igm2Workflow', 'services/ondc/liveIgm', 'services/cottkart/handlers/complaints']) {
    delete require.cache[require.resolve(`../src/${file}`)];
  }
  const fresh = h.startApp();
  require('../src/services/cottkart/handlers/complaints');
  return fresh;
}

let n = 0;
const buyer = (over = {}) => h.context({ message_id: `m${++n}`, action: 'issue', ...over });
// A buyer app: keeps the last state it got and adds its own action
const buyerSays = async (code, extra = {}, { ctx = buyer(), id = 'i1', over = {} } = {}) => {
  const last = h.sent.filter(p => p.context.action === 'on_issue').at(-1)?.message.issue;
  const action = { id: `${code}-${++n}`, descriptor: { code }, updated_at: new Date().toISOString(), ...extra };
  const issue = code === 'OPEN' ? { id, status: 'OPEN', complainant_id: 'B1', category: 'ITEM', sub_category: 'ITM02',
    actors: [{ id: 'B1', type: 'CONSUMER', info: { person: { name: 'Asha' }, contact: { phone: '9000000000', email: 'asha@example.com' } } }, { id: 'S1', type: 'COUNTERPARTY_NP' }],
    refs: [{ ref_type: 'ORDER', ref_id: 'order-1' }, { ref_type: 'ITEM', ref_id: 'P5', tags: [{ list: [{ descriptor: { code: 'quantity.selected.count' }, value: '1' }] }] }],
    descriptor: { code: 'ITM02', short_desc: 'broken', long_desc: 'the lid is broken', images: [{ url: 'https://img.example/1.png' }] },
    created_at: '2026-12-15T00:00:00.000Z', actions: [action], last_action_id: action.id, ...over }
    : { ...last, status: code === 'CLOSED' ? 'CLOSED' : 'PROCESSING', actions: [...last.actions, action], last_action_id: action.id, ...over };
  const answer = await h.call(app.handleIssue, { issue }, ctx);
  return { answer, issue, ctx, action };
};
const ackOf = r => r.answer.message.ack.status;
const cottkart = async (status, data = {}, event_id = `e${++n}`) => {
  await handlerFor('complaint.updated')({ complaint_id: 'C-i1', ondc_issue_id: 'i1', status, ...data }, { tenantId: 1, event_id });
  await h.settle();
};
const rowOf = async (id = 'i1') => (await h.pool.query('SELECT *, TIMESTAMPDIFF(MINUTE, NOW(), expected_response_by) AS response_in, TIMESTAMPDIFF(MINUTE, NOW(), expected_resolution_by) AS resolution_in FROM issue_grievances WHERE issue_id = ?', [id]))[0][0];
const summary = () => h.sent.map(p => [p.context.action, p.message.issue ? p.message.issue.actions?.at(-1).descriptor.code ?? p.message.issue.status : 'order'].join(' '));
const TWO = { options: [{ code: 'NO-ACTION' }, { code: 'REFUND', amount: 60 }], message: 'We can refund the broken jar' };
const pick = code => h.sent.at(-1).message.issue.resolutions.find(r => r.descriptor.code === code).id;
const listOf = (tags, code) => Object.fromEntries(tags.find(t => t.code === code).list.map(l => [l.code, l.value]));
const dueNow = async () => { await h.pool.query("UPDATE cottkart_outbox SET next_attempt_at = NOW() WHERE status = 'pending'"); await runOutbox(); await h.settle(); };

test('IGM 2.0: CottKart drives every step, each restart in between changes nothing, no timer is set', { skip }, async () => {
  const open = await buyerSays('OPEN');
  assert.equal(ackOf(open), 'ACK');
  assert.deepEqual(summary(), ['on_issue PROCESSING']);
  const [b7] = calls(fake, 'B7');
  const { expected_response_by, expected_resolution_by, ...body } = b7.body;
  assert.deepEqual(body, { ondc_issue_id: 'i1', ondc_order_id: 'order-1', cottkart_order_id: '1000', category: 'ITEM', sub_category: 'ITM02',
    description: 'broken\nthe lid is broken', images: ['https://img.example/1.png'], complainant: { name: 'Asha', phone: '9000000000', email: 'asha@example.com' } });
  assert.ok(Math.abs(expected_response_by - Date.now() / 1000 - 7200) < 10 && expected_resolution_by - expected_response_by === 22 * 3600);
  let row = await rowOf();
  assert.deepEqual([row.status, row.cottkart_complaint_id, row.igm_version], ['open', 'C-i1', '2.0']);
  assert.ok(row.response_in >= 118 && row.response_in <= 120 && row.resolution_in >= 1438 && row.resolution_in <= 1440);
  const first = h.sent[0].message.issue;
  assert.deepEqual(first.actors.filter(a => a.type.startsWith('COUNTERPARTY')).map(a => a.info.contact.phone), ['8000000001', '8000000002']);
  assert.deepEqual([first.expected_response_time, first.expected_resolution_time], [{ duration: 'PT2H' }, { duration: 'P1D' }]);

  app = restart();
  await cottkart('processing');
  assert.equal((await rowOf()).status, 'in_progress');
  await cottkart('need_more_info', { info_request: 'Photo of the lid?' });
  assert.equal(h.sent.at(-1).message.issue.additional_info_required[0].info_required.issue_update_info.short_desc, 'Photo of the lid?');

  app = restart();
  await buyerSays('INFO_PROVIDED', { descriptor: { code: 'INFO_PROVIDED', short_desc: 'see photo', images: ['https://img.example/2.png'] } });
  app = restart();
  await cottkart('resolution_proposed', { options: [{ code: 'REFUND', amount: 40 }] });
  await buyerSays('RESOLUTION_REJECTED', { descriptor: { code: 'RESOLUTION_REJECTED', short_desc: 'too little' } });
  await buyerSays('ESCALATED');
  await cottkart('resolution_proposed', TWO);
  const proposed = h.sent.at(-1).message.issue;
  assert.deepEqual(proposed.resolutions.map(r => r.descriptor.code), ['PARENT', 'NO-ACTION', 'REFUND']);
  assert.equal(proposed.resolutions[2].tags[0].list.at(-1).value, '60.00');

  app = restart();
  await buyerSays('RESOLUTION_ACCEPTED', { ref_id: pick('REFUND') });
  assert.deepEqual([h.sent.at(-1).message.issue.resolution.action_triggered, h.sent.at(-1).message.issue.resolution.refund_amount], ['REFUND', '60.00']);
  row = await rowOf();
  assert.deepEqual([row.status, row.resolution_action, row.refund_amount], ['resolved', 'REFUND', '60.00']);
  app = restart();
  await buyerSays('CLOSED');
  assert.equal((await rowOf()).status, 'closed');

  assert.deepEqual(summary(), ['on_issue PROCESSING', 'on_issue NEED-MORE-INFO', 'on_issue PROCESSING', 'on_issue RESOLUTION_PROPOSED', 'on_issue PROCESSING',
    'on_issue PROCESSING', 'on_issue RESOLUTION_PROPOSED', 'on_issue RESOLVED', 'on_update order']);
  const { order } = h.sent.at(-1).message;
  assert.equal(order.quote.price.value, '180.00');
  const returned = order.fulfillments.find(f => f.type === 'Return').tags;
  assert.equal(listOf(returned, 'igm_request').id, 'i1');
  assert.deepEqual([listOf(returned, 'return_request').reason_desc, listOf(returned, 'return_request').reason_id], ['We can refund the broken jar', undefined]);
  assert.deepEqual(calls(fake, 'B8').map(c => [c.path.split('/').at(-2), c.body.action, c.body.message]), [
    ['C-i1', 'INFO_PROVIDED', 'INFO_PROVIDED: see photo'], ['C-i1', 'RESOLUTION_REJECTED', 'RESOLUTION_REJECTED: too little'], ['C-i1', 'ESCALATED', 'ESCALATED'],
    ['C-i1', 'RESOLUTION_ACCEPTED', 'RESOLUTION_ACCEPTED REFUND 60.00'], ['C-i1', 'CLOSED', 'CLOSED']]);
  assert.deepEqual(calls(fake, 'B8')[0].body.images, ['https://img.example/2.png']);
  assert.deepEqual(timers, []);
});

test('nobody reacts: after PROCESSING nothing happens by itself', { skip }, async () => {
  await buyerSays('OPEN');
  await new Promise(r => realSetTimeout(r, 2500)); // the certification timer is 2 s
  await runOutbox(); await h.settle();
  assert.deepEqual(summary(), ['on_issue PROCESSING']);
  assert.deepEqual(timers, []);
});

test('the same request, event or news twice counts once', { skip }, async () => {
  const open = await buyerSays('OPEN');
  assert.equal((await h.call(app.handleIssue, { issue: open.issue }, open.ctx)).message.ack.status, 'ACK');
  await Promise.all([1, 2].map(() => h.call(app.handleIssue, { issue: open.issue }, open.ctx)));
  assert.deepEqual([calls(fake, 'B7').length, h.sent.length], [1, 1]);

  await cottkart('need_more_info', { info_request: 'Photo?' }, 'same');
  await cottkart('need_more_info', { info_request: 'Photo?' }, 'same');
  await cottkart('need_more_info', { info_request: 'Photo?' });
  assert.equal(h.sent.length, 2);
  await cottkart('resolution_proposed', TWO);
  await cottkart('resolution_proposed', TWO);
  assert.equal(h.sent.length, 3);
  const accepted = await buyerSays('RESOLUTION_ACCEPTED', { ref_id: pick('NO-ACTION') });
  await h.call(app.handleIssue, { issue: accepted.issue }, accepted.ctx);
  await cottkart('resolved', { resolution: { action: 'NO-ACTION' } }); // CottKart repeats what was accepted
  const closed = await buyerSays('CLOSED');
  await h.call(app.handleIssue, { issue: closed.issue }, closed.ctx);
  await cottkart('processing');
  assert.deepEqual(summary().slice(3), ['on_issue RESOLVED', 'on_update order']);
  assert.equal(calls(fake, 'B8').length, 2);
  assert.equal(h.sent.at(-1).message.order.quote.price.value, '240.00');
});

test('CottKart down: the complaint is kept and delivered later, the buyer message after it', { skip }, async () => {
  fake.next('B7', { status: 500 });
  await buyerSays('OPEN');
  await buyerSays('ESCALATED');
  assert.deepEqual([calls(fake, 'B7').length, calls(fake, 'B8').length], [1, 0]);
  assert.deepEqual(summary(), ['on_issue PROCESSING', 'on_issue PROCESSING']);
  await dueNow();
  assert.deepEqual([calls(fake, 'B7').length, calls(fake, 'B8').length], [2, 1]);
  assert.equal((await rowOf()).cottkart_complaint_id, 'C-i1');
});

test('buyer app down: the message is sent again with the same id, and an old one never after a newer one', { skip }, async () => {
  h.setBuyerAnswer(() => { throw new Error('connect ECONNREFUSED'); });
  await buyerSays('OPEN');
  h.setBuyerAnswer(() => ({ message: { ack: { status: 'ACK' } } }));
  assert.equal(h.sent.length, 1);
  await dueNow();
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[0].context.message_id, h.sent[1].context.message_id);

  h.setBuyerAnswer(() => { throw new Error('connect ECONNREFUSED'); });
  await cottkart('need_more_info', { info_request: 'Photo?' });
  h.setBuyerAnswer(() => ({ message: { ack: { status: 'ACK' } } }));
  await cottkart('resolution_proposed', TWO);
  await dueNow();
  assert.deepEqual(summary().slice(2), ['on_issue NEED-MORE-INFO', 'on_issue RESOLUTION_PROPOSED']);

  h.setBuyerAnswer(() => ({ message: { ack: { status: 'NACK' } }, error: { code: '20000' } }));
  await cottkart('need_more_info', { info_request: 'Another photo?' });
  const [[job]] = await h.pool.query("SELECT status FROM cottkart_outbox WHERE kind = 'complaint_callback' ORDER BY id DESC LIMIT 1");
  assert.equal(job.status, 'dead', 'a refused message is not repeated, the alert job reports it');
});

test('a step that was not saved is refused and leaves nothing behind', { skip }, async () => {
  await h.pool.query('RENAME TABLE cottkart_outbox TO outbox_away');
  const failed = await buyerSays('OPEN');
  await h.pool.query('RENAME TABLE outbox_away TO cottkart_outbox');
  assert.deepEqual([ackOf(failed), failed.answer.message.error.code], ['NACK', '31001']);
  assert.equal(await rowOf(), undefined);
  assert.equal((await h.call(app.handleIssue, { issue: failed.issue }, failed.ctx)).message.ack.status, 'ACK');
  assert.deepEqual([calls(fake, 'B7').length, h.sent.length], [1, 1]);
});

test('only the buyer app and transaction of the order can open and change a complaint; tenants are separate', { skip }, async () => {
  const code = r => r.answer.message.error?.code;
  const foreign = await buyerSays('OPEN', {}, { ctx: buyer({ bap_id: 'other.example', bap_uri: 'https://other.example' }) });
  assert.equal(code(foreign), '30018');
  assert.equal(code(await buyerSays('OPEN', {}, { over: { refs: [{ ref_type: 'ORDER', ref_id: 'nope' }] } })), '30018');
  assert.deepEqual([await rowOf(), h.sent.length, calls(fake, 'B7').length], [undefined, 0, 0]);

  await buyerSays('OPEN');
  for (const over of [{ transaction_id: 'txn-2' }, { bap_id: 'other.example' }]) assert.equal(code(await buyerSays('ESCALATED', {}, { ctx: buyer(over) })), '30000');
  // The order of a complaint can't be swapped later
  await buyerSays('ESCALATED', {}, { over: { refs: [{ ref_type: 'ORDER', ref_id: 'order-2' }] } });
  assert.equal(h.sent.at(-1).message.issue.refs[0].ref_id, 'order-1');
  await assert.rejects(handlerFor('complaint.updated')({ ondc_issue_id: 'i1', status: 'processing' }, { tenantId: 2, event_id: 'x' }), e => e.permanent === true);

  await h.pool.query("INSERT IGNORE INTO tenants (id, name, slug, status) VALUES (2, 'U', 'u', 'active')");
  await h.pool.query("INSERT INTO issue_grievances (tenant_id, transaction_id, issue_id, status) VALUES (2, 'txn-1', 'i1', 'open')");
  const status = await h.call(app.handleIssueStatus, { issue_id: 'i1' }, buyer({ bap_id: 'other.example' }));
  assert.equal(status.message.ack.status, 'NACK');
});

test('nothing is made up: wrong or incomplete decisions are refused for good', { skip }, async () => {
  await buyerSays('OPEN');
  for (const [status, data, reason] of [
    ['need_more_info', {}, /without a question/], ['resolution_proposed', {}, /without options/], ['resolution_proposed', { options: [{ code: 'REFUND' }] }, /without an amount/],
    ['resolution_proposed', { options: [{ code: 'REPLACEMENT' }] }, /not supported/], ['resolution_proposed', { options: [{ code: 'REFUND', amount: 241 }] }, /more than the 200.00 that is left/],
    ['resolved', {}, /without a resolution/], ['shrug', {}, /unknown complaint status/], ['processing', { complaint_id: 'C-9' }, /we know C-i1/],
  ]) await assert.rejects(cottkart(status, data), e => e.permanent && reason.test(e.message), status);
  assert.equal(h.sent.length, 1);
  await cottkart('resolution_proposed', TWO);
  assert.equal((await buyerSays('RESOLUTION_ACCEPTED', { ref_id: 'R_UNKNOWN' })).answer.message.error.code, '30000');
  await buyerSays('RESOLUTION_ACCEPTED', { ref_id: pick('REFUND') });
  await assert.rejects(cottkart('resolved', { resolution: { action: 'REFUND', amount: 10 } }), /already resolved/);
});

test('missing contact settings are an error, not a sample phone number', { skip }, async () => {
  for (const name of Object.keys(ENV)) {
    delete process.env[name];
    const r = await buyerSays('OPEN');
    assert.equal(r.answer.message.error.code, '31001', name);
    process.env[name] = ENV[name];
  }
  assert.deepEqual([h.sent.length, await rowOf()], [0, undefined]);
});

test('/issue_status answers from the database after a restart', { skip }, async () => {
  await buyerSays('OPEN');
  await cottkart('resolved', { resolution: { action: 'REFUND', amount: 25 }, message: 'Refunded' });
  app = restart();
  const ctx = buyer({ action: 'issue_status' });
  await h.call(app.handleIssueStatus, { issue_id: 'i1' }, ctx);
  const answer = h.sent.at(-1);
  assert.deepEqual([answer.context.action, answer.context.message_id, answer.message.issue.status, answer.message.issue.resolution.refund_amount],
    ['on_issue_status', ctx.message_id, 'RESOLVED', '25.00']);
  assert.equal((await h.call(app.handleIssueStatus, { issue_id: 'nope' }, buyer())).message.error.code, '30000');
});

test('refund.processed tells the buyer app once, with the reason of CottKart, and only for the agreed amount', { skip }, async () => {
  const refund = (id, amount) => tellListeners({ id, tenant_id: 1, ondc_order_id: 'order-1', amount, utr: 'U1', reason: 'Damaged jar' }).then(h.settle);
  await buyerSays('OPEN');
  await refund(1, '60.00');
  await cottkart('resolved', { resolution: { action: 'REFUND', amount: 60 } });
  h.reset();
  await refund(2, '99.00'); // of a return, say
  assert.deepEqual(h.sent, []);
  await refund(3, '60.00'); await refund(3, '60.00');
  assert.deepEqual(summary(), ['on_update order']);
  const { order } = h.sent[0].message;
  assert.equal(order.quote.price.value, '180.00');
  assert.equal(listOf(order.fulfillments.find(f => f.type === 'Return').tags, 'return_request').reason_desc, 'Damaged jar');
  await h.call(app.handleIssue, { issue: { id: 'i1', status: 'CLOSED', actions: [{ id: 'c', descriptor: { code: 'CLOSED' } }], last_action_id: 'c' } }, buyer());
  assert.equal(h.sent.length, 1, 'closing does not repeat it');
  assert.equal((await rowOf()).status, 'closed');

  // A second complaint about the same order starts from the refunded order
  await buyerSays('OPEN', {}, { id: 'i2' });
  await cottkart('resolved', { complaint_id: 'C-i2', ondc_issue_id: 'i2', resolution: { action: 'REFUND', amount: 100 } });
  await refund(4, '100.00');
  assert.equal(h.sent.at(-1).message.order.quote.price.value, '80.00');
});

// A complaint of CottKart with this refund, agreed and told to the buyer app
const refunded = async (id, amount, meta = {}) => {
  await buyerSays('OPEN', {}, { id });
  await cottkart('resolved', { complaint_id: `C-${id}`, ondc_issue_id: id, resolution: { action: 'REFUND', amount } });
  await tellListeners({ id: ++n, tenant_id: 1, ondc_order_id: 'order-1', amount: amount.toFixed(2), reason: 'Damaged' }, meta);
  await h.settle();
};
const orderNow = async () => { h.reset(); await h.call(app.handleStatus, { order_id: 'order-1' }); return h.sent.at(-1).message.order; };
const stored = async () => (await h.pool.query('SELECT * FROM ondc_orders'))[0][0];
// The total is the sum of the lines and no item is lost or counted twice
const checkSums = (o, count = 2) => {
  assert.equal(Number(o.quote.price.value), o.quote.breakup.reduce((sum, b) => sum + Number(b.price.value), 0));
  assert.equal(o.items.filter(i => i.id === 'P5').reduce((sum, i) => sum + i.quantity.count, 0), count);
};

test('after a complaint refund every message has the refunded order; the stored order and the settlement count it once', { skip }, async () => {
  for (const s of ['shipped', 'delivered']) await updateOrderStatus('order-1', s, { source: 'cottkart' });
  // An earlier return of one jar, refunded with 90
  await h.pool.query('INSERT INTO ondc_returns SET ?', [{ tenant_id: 1, ondc_order_id: 'order-1', ondc_return_id: 'R1', item_id: 'P5', qty: 1, status: 'return_delivered',
    refund_amount: 90, fulfillment: JSON.stringify({ id: 'R1', type: 'Return', tags: [] }) }]);
  await refunded('i1', 60);
  const told = h.sent.at(-1).message.order;
  assert.equal(told.quote.price.value, '90.00');
  assert.deepEqual(told.fulfillments.filter(f => f.type === 'Return').map(f => f.id), ['R1', 'igm-i1']);
  checkSums(told);

  app = restart();
  const shown = await orderNow();
  assert.deepEqual([shown.quote, shown.items, shown.fulfillments.map(f => f.id)], [told.quote, told.items, told.fulfillments.map(f => f.id)]);

  const row = await stored();
  assert.deepEqual([Number(row.total_amount), row.on_confirm.order.quote.price.value], [240, '240.00']);
  await h.pool.query('INSERT INTO ondc_refunds (tenant_id, ondc_order_id, event_id, amount) VALUES (1, ?, ?, 90), (1, ?, ?, 60)', ['order-1', 'x1', 'order-1', 'x2']);
  assert.equal((await settleOrder(1, 'order-1', { create: true })).refund_amount, '150.00');
});

test('a part cancel after a complaint refund: both are in the message, the stored order has the part cancel only', { skip }, async () => {
  await refunded('i1', 60);
  h.reset();
  await handlerFor('order.cancelled')({ ondc_order_id: 'order-1', cancelled_by: 'vendor', reason: 'out_of_stock', items: [{ product_id: 5, qty: 1 }] }, { tenantId: 1, event_id: 'pc' });
  await h.settle();
  const told = h.sent.at(-1);
  assert.deepEqual([told.context.action, told.message.order.quote.price.value], ['on_update', '80.00']);
  checkSums(told.message.order);
  assert.equal(Number((await stored()).total_amount), 140);
  const shown = await orderNow();
  assert.equal(shown.quote.price.value, '80.00');
  checkSums(shown);
  assert.equal((await settleOrder(1, 'order-1', { create: true })).refund_amount, '160.00');
});

test('refund.processed that says what it is for: exactly that complaint, and no complaint for a return', { skip }, async () => {
  const refund = (about, amount = '60.00') => tellListeners({ id: ++n, tenant_id: 1, ondc_order_id: 'order-1', amount, reason: 'r' }, about).then(h.settle);
  for (const id of ['i1', 'i2']) {
    await buyerSays('OPEN', {}, { id });
    await cottkart('resolved', { complaint_id: `C-${id}`, ondc_issue_id: id, resolution: { action: 'REFUND', amount: 60 } });
  }
  h.reset();
  await refund({ return_request_id: 'R1000-R1' });
  assert.deepEqual(h.sent, []);
  await assert.rejects(refund({ complaint_id: 'C-i9' }), /no refunded complaint/);
  await assert.rejects(refund({ ondc_issue_id: 'i1', complaint_id: 'C-i2' }), /no refunded complaint/);
  const done = async () => (await h.pool.query("SELECT issue_id FROM issue_grievances WHERE session->>'$.refunded' IS NOT NULL ORDER BY id"))[0].map(r => r.issue_id);
  await refund({ complaint_id: 'C-i2' }, '55.00'); // the amount doesn't matter then
  assert.deepEqual([await done(), summary()], [['i2'], ['on_update order']]);
  await refund({ ondc_issue_id: 'i2' });
  assert.equal(h.sent.length, 1);
  await refund({});
  assert.deepEqual(await done(), ['i1', 'i2']);
});

test('IGM 1.0: PROCESSING, a question, an escalation, RESOLVED by on_issue_status, then the refund', { skip }, async () => {
  const say = (over, ctx = buyer()) => h.call(app.handleIssue, { issue: { id: 'i1', status: 'OPEN', issue_type: 'ISSUE', category: 'ITEM', sub_category: 'ITM02',
    complainant_info: { person: { name: 'Asha' }, contact: { phone: '9000000000' } }, order_details: { id: 'order-1', items: [{ id: 'P5', quantity: 1 }] },
    description: { short_desc: 'broken', images: ['https://img.example/1.png'] }, created_at: '2026-12-15T00:00:00.000Z', updated_at: '2026-12-15T00:00:00.000Z', ...over } }, ctx);
  await say({}); await say({});
  app = restart();
  const [b7] = calls(fake, 'B7');
  assert.deepEqual([calls(fake, 'B7').length, b7.body.description, b7.body.images[0], b7.body.complainant.name], [1, 'broken', 'https://img.example/1.png', 'Asha']);
  await cottkart('need_more_info', { info_request: 'Which jar?' });
  await say({ description: { short_desc: 'the big one' }, updated_at: '2026-12-15T01:00:00.000Z' });
  await say({ issue_type: 'GRIEVANCE', updated_at: '2026-12-15T02:00:00.000Z', issue_actions: { complainant_actions: [{ complainant_action: 'ESCALATE', short_desc: 'too slow', updated_at: '2026-12-15T02:00:00.000Z' }] } });
  assert.deepEqual(calls(fake, 'B8').map(c => c.body.message), ['INFO_PROVIDED: the big one', 'ESCALATED: too slow']);
  app = restart();
  await cottkart('resolution_proposed', TWO); // no choice in 1.0: asked as a question
  assert.equal(h.sent.at(-1).message.issue.issue_actions.respondent_actions.at(-1).short_desc, 'We can refund the broken jar NO-ACTION / REFUND Rs 60');
  await cottkart('resolution_proposed', { options: [{ code: 'REFUND', amount: 60 }], message: 'Refund for one jar' });
  assert.deepEqual(h.sent.map(p => [p.context.action, p.message.issue.status]), [['on_issue', 'OPEN'], ['on_issue_status', 'OPEN'], ['on_issue', 'OPEN'],
    ['on_issue', 'OPEN'], ['on_issue_status', 'OPEN'], ['on_issue_status', 'RESOLVED']]);
  const { issue } = h.sent.at(-1).message;
  assert.equal(issue.actions, undefined);
  assert.deepEqual([issue.resolution.action_triggered, issue.resolution.refund_amount, issue.resolution.short_desc], ['REFUND', '60.00', 'Refund for one jar']);
  assert.equal(issue.resolution_provider.respondent_info.resolution_support.gros[0].contact.phone, '8000000002');
  await say({ status: 'CLOSED', updated_at: '2026-12-15T03:00:00.000Z' });
  assert.deepEqual([h.sent.length, h.sent.at(-1).context.action, h.sent.at(-1).message.order.quote.price.value], [7, 'on_update', '180.00']);
  assert.equal(/9059304940|9450394140|9949595059|9605960796|9999999999/.test(JSON.stringify(h.sent.slice(0, 6))), false);
  assert.deepEqual(timers, []);
});

test('dashboard: remarks only, own tenant only', { skip }, async () => {
  await buyerSays('OPEN');
  const { id } = await rowOf();
  const ask = async (handler, body, tenant = 1) => {
    const res = { status(code) { this.code = code; return this; }, json(answer) { this.answer = answer; return this; } };
    await handler({ params: { id }, query: {}, body, tenant: { id: tenant } }, res);
    return res;
  };
  assert.equal((await ask(updateIssue, { status: 'resolved' })).code, 400);
  assert.equal((await ask(updateIssue, { remarks: 'x', resolution: 'y' })).code, 400);
  assert.equal((await ask(updateIssue, { remarks: 'called the shop' }, 2)).code, 404);
  assert.equal((await ask(updateIssue, { remarks: 'called the shop' })).code, 200);
  const row = await rowOf();
  assert.deepEqual([row.status, row.resolution, row.remarks], ['open', null, 'called the shop']);
  assert.equal((await ask(getIssue, {}, 2)).code, 404);
  assert.doesNotMatch(JSON.stringify((await ask(getRawPayload, {})).answer), /Asha|9000000000|asha@/);
  assert.equal('session' in (await ask(getIssue, {})).answer.data, false);
  assert.equal((await ask(getIssues, {})).answer.data.issues[0].complainant_name, 'Asha');
});

test('a refund may not exceed what is left of the item', { skip }, async () => {
  await refunded('i1', 150);
  await buyerSays('OPEN', {}, { id: 'i2' });
  const decide = amount => cottkart('resolved', { complaint_id: 'C-i2', ondc_issue_id: 'i2', resolution: { action: 'REFUND', amount } });
  await assert.rejects(decide(60), /more than the 50.00 that is left/);
  await decide(50);
  assert.equal((await rowOf('i2')).refund_amount, '50.00');
});
