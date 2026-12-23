// The life of a live order between /confirm and the vendor (plan §6.2). ondc_orders.confirm_state:
//   validating   → saved, asking CottKart to hold it
//   awaiting_ack → on hold, on_confirm sent, the buyer app has not accepted yet
//   accepted     → the buyer app accepted; the outbox releases it to the vendor
//   failed       → refused by us (on_confirm is NULL), or cancelled with 998 (on_confirm is set)
// Each step is one UPDATE that names the state it expects, so a step that two requests or two servers try
// happens once. After a crash the buyer app's retry, the outbox or resumeConfirms carries on.
const { pool } = require('../../config/database');
const { cottkartClient } = require('../cottkart/client');
const { enqueue, registerOutbox, runOutbox } = require('../cottkart/outbox');
const { sendCallback, updateOrderStatus } = require('./order.service');
const { STATUS, toStatus } = require('./statusMap');
const { sellerConfig } = require('./liveQuote');
const logger = require('../../utils/logger');

// Loaded when called: orderEvents needs the payload builders, which load this file
const moveOrder = (...args) => require('./orderEvents').moveOrder(...args);

const CONFIRM_WINDOW_MINUTES = 10; // how long we keep offering on_confirm; CottKart's hold is longer (Q13)
const TERMINAL = ['delivered', 'cancelled', 'rto_delivered', 'rto_disposed'];

const inTransaction = async work => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
};
// The job is safe in the database; this only saves the buyer up to 30 seconds
const runOutboxNow = () => runOutbox().catch(e => logger.error(`outbox run failed: ${e.message}`));

// We never confirmed it, so to the buyer app it does not exist (30018)
const wasRefused = row => row.confirm_state === 'failed' && !row.on_confirm;
// Not settled with the buyer app yet (31003)
const isConfirming = row => ['validating', 'awaiting_ack', 'failed'].includes(row.confirm_state) && row.status === 'created';

// validating → awaiting_ack. False when another request got there first.
const saveHold = async (orderId, { cottkartOrderId, quoteId, holdExpiresAt, message }) => {
  const [result] = await pool.query(
    `UPDATE ondc_orders SET confirm_state = 'awaiting_ack', cottkart_order_id = ?, quote_id = ?, hold_expires_at = FROM_UNIXTIME(?),
       on_confirm = ?, last_push_error = NULL, cottkart_synced_at = NOW() WHERE ondc_order_id = ? AND confirm_state = 'validating'`,
    [String(cottkartOrderId), quoteId, holdExpiresAt, JSON.stringify(message), orderId]);
  return result.affectedRows > 0;
};

// validating → failed, nothing is sent: the buyer app gets a NACK, or stopped asking
const refuseOrder = async (orderId, reason) => {
  const [result] = await pool.query(
    "UPDATE ondc_orders SET confirm_state = 'failed', last_push_error = ? WHERE ondc_order_id = ? AND confirm_state = 'validating'", [reason, orderId]);
  if (result.affectedRows) await updateOrderStatus(orderId, 'cancelled', { detail: `not confirmed: ${reason}` });
  return result.affectedRows > 0;
};

// awaiting_ack → accepted, and the release job in the same transaction
const acceptOrder = async orderId => {
  const accepted = await inTransaction(async conn => {
    const [result] = await conn.query(
      "UPDATE ondc_orders SET confirm_state = 'accepted' WHERE ondc_order_id = ? AND confirm_state = 'awaiting_ack' AND status = 'created'", [orderId]);
    if (!result.affectedRows) return null;
    const [[row]] = await conn.query('SELECT tenant_id, cottkart_order_id, raw_payload FROM ondc_orders WHERE ondc_order_id = ?', [orderId]);
    await enqueueRelease({ ...row, ondc_order_id: orderId }, orderId, conn);
    return row;
  });
  if (!accepted) return;
  runOutboxNow();
  require('../../controllers/order.controller').announceOrder(accepted.tenant_id, accepted.raw_payload);
};
const enqueueRelease = (row, dedupeKey, conn) => enqueue({ tenantId: row.tenant_id, kind: 'release', ref: row.ondc_order_id, dedupeKey,
  params: { id: row.cottkart_order_id }, body: { ondc_order_id: row.ondc_order_id } }, conn);

// The vendor has not seen the order and won't: free the hold (998) and tell the buyer app.
const cancelUnconfirmed = async (orderId, fromState, detail) => {
  const [[row]] = await pool.query('SELECT tenant_id, cottkart_order_id FROM ondc_orders WHERE ondc_order_id = ?', [orderId]);
  const config = await sellerConfig(row.tenant_id);
  const changed = await inTransaction(async conn => {
    const [result] = await conn.query(
      `UPDATE ondc_orders SET confirm_state = 'failed', cancel_reason_code = '998', cancelled_by = ?, last_push_error = ?
       WHERE ondc_order_id = ? AND confirm_state = ? AND status = 'created'`, [config?.subscriber_id, detail.slice(0, 1000), orderId, fromState]);
    if (!result.affectedRows) return false;
    await enqueue({ tenantId: row.tenant_id, kind: 'cancel', ref: orderId, dedupeKey: `${orderId}:998`,
      params: { id: row.cottkart_order_id }, body: { ondc_cancel_reason_code: '998', requested_by: 'system' } }, conn);
    return true;
  });
  if (!changed) return;
  logger.warn(`order ${orderId} (tenant ${row.tenant_id}) cancelled with 998: ${detail}`);
  runOutboxNow();
  await tellCancelled(orderId);
};
const tellCancelled = async orderId => {
  const [[row]] = await pool.query('SELECT cancel_reason_code, cancelled_by, last_push_error FROM ondc_orders WHERE ondc_order_id = ?', [orderId]);
  await moveOrder(orderId, 'cancelled', { source: 'ondc', detail: `998: ${row.last_push_error}`,
    cancel: { reason_code: row.cancel_reason_code, cancelled_by: row.cancelled_by } });
};

// Sends on_confirm and acts on the answer. For an order that is past this step the answer changes nothing.
const sendOnConfirm = async (orderId, context, message, config) => {
  const answer = await sendCallback(context.bap_uri, 'on_confirm', context, message, config);
  const nacked = answer.nackCode || answer.message?.ack?.status === 'NACK';
  if (answer.acked) await acceptOrder(orderId);
  else if (nacked && answer.nackCode !== '23001' && !(answer.httpStatus >= 500)) {
    await cancelUnconfirmed(orderId, 'awaiting_ack', `the buyer app refused on_confirm [${answer.nackCode || 'no code'}]`);
  } else logger.warn(`order ${orderId}: on_confirm not accepted yet [${answer.nackCode || answer.httpStatus || 'no answer'}], will be sent again`);
};

registerOutbox('release', {
  final: 'Not retried: the order was then cancelled (998), or a later release went through',
  call: async (job, client) => {
    const [[order]] = await pool.query('SELECT status, hold_expires_at < NOW() AS expired FROM ondc_orders WHERE ondc_order_id = ?', [job.ondc_ref]);
    if (order.status === 'cancelled') return { status: 'cancelled' };
    try {
      return await client.call('B2a', { params: job.params, body: job.payload });
    } catch (e) {
      if (order.expired) throw Object.assign(new Error(e.message), { retryable: false }); // CottKart has let the stock go
      throw e;
    }
  },
  onDone: async (job, answer) => {
    const status = toStatus(answer?.status);
    if (!status || status === 'created') throw new Error(`CottKart answered "${answer?.status}"`);
    if (status === 'cancelled') await cancelUnconfirmed(job.ondc_ref, 'accepted', 'CottKart had already dropped the order');
    else await moveOrder(job.ondc_ref, status, { source: 'cottkart', detail: 'released' });
  },
  onDead: (job, err) => cancelUnconfirmed(job.ondc_ref, 'accepted', `could not release the order: ${err.message}`),
});
registerOutbox('cancel', {
  call: 'B5',
  onDone: async (job, answer) => {
    if (!answer?.accepted) return logger.error(`CottKart did not cancel ${job.ondc_ref}: ${answer?.reason}`);
    // A dead job that was retried by hand: what onDead wrote is no longer true
    await pool.query("UPDATE ondc_orders SET last_push_error = NULL WHERE ondc_order_id = ? AND last_push_error LIKE 'cancel not delivered to CottKart:%'", [job.ondc_ref]);
  },
  onDead: (job, err) => pool.query('UPDATE ondc_orders SET last_push_error = ? WHERE ondc_order_id = ?',
    [`cancel not delivered to CottKart: ${err.message}`.slice(0, 1000), job.ondc_ref]),
});

// Picks up orders that a crash or a silent buyer app left halfway. Runs with the outbox, every 30 seconds.
const resumeConfirms = async () => {
  const each = async (rows, work) => {
    for (const row of rows) await work(row).catch(e => logger.error(`confirm of ${row.ondc_order_id} (tenant ${row.tenant_id}) not resumed: ${e.message}`));
  };
  // 100 s: longer than one sendCallback with its own three tries
  const [waiting] = await pool.query(
    `SELECT *, (cottkart_synced_at < NOW() - INTERVAL ? MINUTE OR hold_expires_at < NOW()) AS expired FROM ondc_orders
     WHERE confirm_state = 'awaiting_ack' AND status = 'created' AND is_test = 0 AND updated_at < NOW() - INTERVAL 100 SECOND`, [CONFIRM_WINDOW_MINUTES]);
  await each(waiting, async row => {
    const [claim] = await pool.query(
      "UPDATE ondc_orders SET updated_at = NOW() WHERE id = ? AND confirm_state = 'awaiting_ack' AND status = 'created' AND updated_at < NOW() - INTERVAL 100 SECOND", [row.id]);
    if (!claim.affectedRows) return;
    if (row.expired) return cancelUnconfirmed(row.ondc_order_id, 'awaiting_ack', 'the buyer app never accepted on_confirm');
    await sendOnConfirm(row.ondc_order_id, row.raw_payload.context, row.on_confirm, await sellerConfig(row.tenant_id));
  });
  // A CottKart hold that came after a timeout ends by itself
  const [abandoned] = await pool.query(
    "SELECT ondc_order_id, tenant_id FROM ondc_orders WHERE confirm_state = 'validating' AND is_test = 0 AND updated_at < NOW() - INTERVAL 1 HOUR");
  await each(abandoned, row => refuseOrder(row.ondc_order_id, 'the buyer app did not repeat /confirm'));
  const [unfinished] = await pool.query(
    "SELECT ondc_order_id, tenant_id, confirm_state, on_confirm, last_push_error FROM ondc_orders WHERE confirm_state = 'failed' AND status = 'created' AND is_test = 0 AND updated_at < NOW() - INTERVAL 1 MINUTE");
  await each(unfinished, row => (wasRefused(row)
    ? updateOrderStatus(row.ondc_order_id, 'cancelled', { detail: `not confirmed: ${row.last_push_error}` })
    : tellCancelled(row.ondc_order_id)));
};

// CottKart's order and shipment → our status. A cancelled shipment is not a cancelled order: it may be booked again.
const statusFromCottkart = ({ status, shipment }) => {
  const booked = shipment?.status === 'pending' && shipment.awb ? 'agent_assigned' : toStatus(shipment?.status);
  // A failed order is not a failed delivery; only the shipment can say that
  return [status === 'failed' ? null : toStatus(status), booked === 'cancelled' ? null : booked].filter(Boolean)
    .reduce((best, s) => (best && STATUS[best].rank > STATUS[s].rank ? best : s), null);
};

// Asks CottKart (B3) for the order and moves ours along. Throws when CottKart can't answer.
const refreshOrder = async row => {
  const answer = await (await cottkartClient(row.tenant_id)).call('B3', { params: { id: row.cottkart_order_id } });
  await pool.query(
    `UPDATE ondc_orders SET cottkart_synced_at = NOW(), updated_at = NOW(), awb = COALESCE(?, awb),
       tracking_url = COALESCE(?, tracking_url), invoice_url = COALESCE(?, invoice_url) WHERE id = ?`,
    [answer.shipment?.awb ?? null, answer.shipment?.tracking_url ?? null, answer.invoice_url ?? null, row.id]);
  const status = statusFromCottkart(answer);
  if (!status) throw new Error(`CottKart order status "${answer.status}" is unknown`);
  if (status === 'created' && row.confirm_state === 'accepted') {
    // The release never arrived. A new key, because the first job may be finished or dead.
    await enqueueRelease(row, `${row.ondc_order_id}:${new Date().toISOString().slice(0, 13)}`);
    runOutboxNow();
  } else if (status !== 'created' && status !== row.status) {
    const ended = status === 'cancelled' || status === 'rto_initiated';
    const config = ended && await sellerConfig(row.tenant_id);
    await moveOrder(row.ondc_order_id, status, { source: 'cottkart', detail: 'B3',
      ...(ended ? { cancel: { reason_code: answer.cancel?.reason_code, cancelled_by: answer.cancel?.by === 'buyer' ? row.bap_id : config?.subscriber_id } } : {}) });
  }
};

// Older than 10 minutes and not finished
const needsRefresh = async row => {
  if (TERMINAL.includes(row.status) || !row.cottkart_order_id) return false;
  const [[{ stale }]] = await pool.query(
    'SELECT cottkart_synced_at IS NULL OR cottkart_synced_at < NOW() - INTERVAL 10 MINUTE AS stale FROM ondc_orders WHERE id = ?', [row.id]);
  return Boolean(stale);
};

// The buyer's cancel at CottKart (B5). True when it agreed, false when it refused. Throws when it can't answer.
// part = { ondc_cancel_id, items } for a part cancel: the id lets CottKart recognise a repeat.
const cancelAtCottkart = async (tenantId, cottkartOrderId, reasonCode, part = {}) => {
  const client = await cottkartClient(tenantId);
  const answer = await client.call('B5', { params: { id: cottkartOrderId }, body: { ondc_cancel_reason_code: reasonCode, requested_by: 'buyer', ...part } });
  return answer.accepted === true;
};

// Saves a full cancel by the buyer and, with it, the on_cancel we owe; answerBuyer sends it.
// messageId: the /cancel it answers. Returns the result of updateOrderStatus.
const saveBuyerCancel = async (orderId, tenantId, reasonCode, bapId, messageId = null) => {
  await pool.query("UPDATE ondc_orders SET cancel_reason_code = ?, cancelled_by = ? WHERE ondc_order_id = ? AND status <> 'cancelled'", [reasonCode, bapId, orderId]);
  return updateOrderStatus(orderId, 'cancelled', { detail: `reason ${reasonCode} by ${bapId}`, tenantId, callback: messageId ? { message_id: messageId } : true });
};

module.exports = { TERMINAL, wasRefused, isConfirming, saveHold, refuseOrder, sendOnConfirm, resumeConfirms, refreshOrder, needsRefresh,
  cancelAtCottkart, saveBuyerCancel, inTransaction, runOutboxNow };
