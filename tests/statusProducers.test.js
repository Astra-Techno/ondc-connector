const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const { randomUUID } = require('crypto');

function load(file, mocks) {
  const filename = path.resolve(file), nativeRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, require: name => mocks[name] || nativeRequire(name),
    process: { env: {} }, console,
  }, { filename });
  return module.exports;
}

test('LSP status relay serializes duplicate events and refuses delivery regressions', async () => {
  const sent = [], states = [];
  const controller = load('src/controllers/logistics.controller.js', {
    uuid: { v4: randomUUID }, '../utils/logger': { info() {}, warn() {} },
    '../services/logistics/lsp.service': {},
    '../services/ondc/order.service': { sendCallback: async (uri, api, ctx, msg) => {
      await Promise.resolve(); sent.push(msg); return { message: { ack: { status: 'ACK' } } };
    } },
  });
  await controller.startLogisticsFlow({ id: 'order-1', fulfillments: [{ id: 'f1', type: 'Delivery' }] },
    { bap_uri: 'https://buyer.example' }, { id: 1 }, { txnId: 'logistics-1', lsContext: {} }, null, state => states.push(state));
  const status = code => ({ context: { transaction_id: 'logistics-1' }, message: {
    order: { fulfillments: [{ state: { descriptor: { code } } }] },
  } });
  await Promise.all([controller.handleLogisticsOnStatus(status('Order-delivered')),
    controller.handleLogisticsOnStatus(status('Order-delivered'))]);
  await controller.handleLogisticsOnStatus(status('Packed'));
  assert.equal(sent.length, 1);
  assert.deepEqual(states, ['Order-delivered']);
  assert.equal(sent[0].order.state, 'Completed');
  await controller.handleLogisticsOnStatus(status('RTO-Initiated'));
  assert.equal(sent.at(-1).order.state, 'Cancelled');
});
