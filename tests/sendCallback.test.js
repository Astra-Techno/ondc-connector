const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
process.env.NODE_ENV = 'test';
const axios = require('axios');
const { pool } = require('../src/config/database');
const { sendCallback } = require('../src/services/ondc/order.service');

const updates = [];
let nextId, answer;
pool.query = async (sql, params) => {
  if (/^\s*INSERT INTO ondc_transactions/.test(sql)) return [{ insertId: nextId++ }];
  if (/^\s*UPDATE ondc_transactions/.test(sql)) updates.push(params);
  return [[]];
};
axios.post = async () => answer();
beforeEach(() => { updates.length = 0; nextId = 41; });
after(() => pool.end());

const ctx = { domain: 'ONDC:RET10', transaction_id: 't1', message_id: 'm1', bap_id: 'buyer.example' };
const send = () => sendCallback('https://buyer.example', 'on_status', ctx, { order: {} }, { id: 1 }, 1);

test('ACK keeps the old return shape and adds acked', async () => {
  answer = () => ({ status: 200, data: { message: { ack: { status: 'ACK' } } } });
  const r = await send();
  assert.equal(r.message.ack.status, 'ACK');
  assert.deepEqual([r.acked, r.nackCode, r.httpStatus], [true, null, 200]);
  assert.deepEqual([updates[0][0], updates[0].at(-1)], ['success', 41]);
});

test('NACK with HTTP 200 is not a success, in both places the code can be', async () => {
  for (const data of [
    { message: { ack: { status: 'NACK' } }, error: { code: '23002' } },
    { message: { ack: { status: 'NACK' }, error: { code: 23002 } } },
  ]) {
    updates.length = 0;
    answer = () => ({ status: 200, data });
    const r = await send();
    assert.deepEqual([r.acked, r.nackCode], [false, '23002']);
    assert.equal(updates[0][0], 'failed');
  }
});

test('no answer and HTTP 500 are told apart', async () => {
  answer = () => { throw new Error('ETIMEDOUT'); };
  assert.deepEqual(await send(), { acked: false, nackCode: null, httpStatus: null });
  answer = () => { throw Object.assign(new Error('500'), { response: { status: 500, data: {} } }); };
  assert.deepEqual(await send(), { acked: false, nackCode: null, httpStatus: 500 });
});

test('two callbacks in one transaction each update their own row', async () => {
  answer = () => ({ status: 200, data: { message: { ack: { status: 'ACK' } } } });
  await send(); await send();
  assert.deepEqual(updates.map(u => u.at(-1)), [41, 42]);
});
