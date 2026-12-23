const { skip } = require('./helpers/testDb');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const winston = require('winston');
const axios = require('axios');
const h = require('./helpers/ondcApp');
const { startLive, confirmLive, liveOrder } = require('./helpers/liveOrder');
const logger = require('../src/utils/logger');

let server, base, fake, written = '';
const stream = new Writable({ write(chunk, _, done) { written += chunk; done(); } });
for (const log of [logger, logger.ondcTrace]) log.add(new winston.transports.Stream({ stream, format: winston.format.json() }));

const PERSONAL = /Meenakshi|9812345678|meena@mail\.example|14 Lotus Street/;
const order = liveOrder({
  billing: { name: 'Meenakshi', phone: '9812345678', email: 'meena@mail.example', address: { building: '14 Lotus Street' } },
  fulfillments: [{ id: 'f1', type: 'Delivery', end: { contact: { phone: '9812345678' },
    location: { gps: '13.08,80.27', address: { name: 'Meenakshi', building: '14 Lotus Street', area_code: '600001' } } } }],
});

before(async () => {
  if (skip) return;
  fake = await startLive();
  server = require('../server').listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await fake?.close(); await h.pool.end(); });

const post = async (action, message, over = {}) => {
  await fetch(`${base}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ context: h.context({ action, ...over }), message }) });
  await h.settle();
};

test('a live order leaves no name, phone, email or address in the logs, even when the buyer app echoes them', { skip }, async () => {
  h.setBuyerAnswer(payload => ({ message: { ack: { status: 'ACK' } }, echo: payload.message }));
  await post('init', { order });
  await post('confirm', { order });
  assert.ok(h.sent.some(p => p.context.action === 'on_confirm'));
  await post('status', { order_id: 'order-1' });
  await post('issue', { issue: { id: 'i1', status: 'OPEN', category: 'ITEM', order_details: { id: 'order-1' },
    complainant_info: { person: { name: 'Meenakshi' }, contact: { phone: '9812345678', email: 'meena@mail.example' } } } });
  await post('catalog_rejection', { order });
  // Looks like Pramaan, but is not
  await post('select', { order }, { bap_id: 'pramaan.ondc.org.evil.example', bap_uri: 'https://evil.example' });
  assert.ok(written.includes('on_confirm'));
  assert.doesNotMatch(written, PERSONAL);
});

test('nor does a buyer app that refuses and repeats the request', { skip }, async () => {
  const real = axios.post;
  axios.post = async (url, payload) => {
    throw Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { got: payload.message, error: { code: '30000' } } } });
  };
  const { sendCallback } = require('../src/services/ondc/order.service');
  await sendCallback('https://buyer.example', 'on_status', h.context(), { order }, { id: 1 }, 1);
  axios.post = real;
  assert.match(written, /code 30000/);
  assert.doesNotMatch(written, PERSONAL);
});

test('complaints go to the ONDC log service without names, phones and emails; the message itself keeps them', () => {
  const { scrubPII } = require('../src/services/ondc/logPublisher.service');
  const who = { person: { name: 'Asha' }, contact: { phone: '9876543210', email: 'asha@mail.example' } };
  const message = { issue: {
    id: 'i1', descriptor: { code: 'ITM02', short_desc: 'broken', images: [{ url: 'https://img.example/1.png' }] },
    actors: [{ id: 'B1', info: { org: { name: 'buyer.example::ONDC:RET10' }, ...who } }], // 2.0
    actions: [{ id: 'a', actor_details: { name: 'Asha', contact: who.contact } }],
    complainant_info: who, // 1.0
    issue_actions: { complainant_actions: [{ complainant_action: 'OPEN', updated_by: who }] },
    resolution_provider: { respondent_info: { resolution_support: { respondentEmail: 'asha@mail.example', gros: [who] } } },
  } };
  const before = structuredClone(message);
  const { issue } = scrubPII({ context: {}, message }).message;
  assert.equal(/Asha|9876543210|asha@/.test(JSON.stringify(issue)), false);
  assert.deepEqual([issue.id, issue.descriptor, issue.actors[0].info.org], ['i1', before.issue.descriptor, before.issue.actors[0].info.org]);
  assert.deepEqual(message, before);
});

test('the ONDC log service gets no exact address of a live order; certification logs stay as certified', () => {
  const { scrubPII } = require('../src/services/ondc/logPublisher.service');
  const address = { name: 'Asha', building: 'House 5', street: 'Car Street', locality: 'Anna Nagar', city: 'Chennai', area_code: '600001' };
  const order = { billing: { name: 'Asha', address }, fulfillments: [{ end: { person: { name: 'Asha' }, location: { gps: '13.081234,80.271234', address } } }] };
  const live = scrubPII({ context: { bap_id: 'buyer.example' }, message: { order } });
  assert.doesNotMatch(JSON.stringify(live), /Asha|House 5|Car Street|Anna Nagar|13\.0812/);
  const { location } = live.message.order.fulfillments[0].end;
  assert.deepEqual([location.gps, location.address.city, location.address.area_code], ['13.08,80.27', 'Chennai', '600001']);
  assert.equal(scrubPII({ context: { bap_id: 'workbench.ondc.tech' }, message: { order } }).message.order.fulfillments[0].end.location.gps, '13.081234,80.271234');
});
