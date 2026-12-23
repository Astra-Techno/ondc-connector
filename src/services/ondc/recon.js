// Live /recon and /on_recon: the buyer app's figures are stored and checked by CottKart (B9).
// One outbox job per message, so it survives a restart and CottKart being down; until CottKart has answered,
// /recon gets no on_recon at all.
const crypto = require('crypto');
const { pool } = require('../../config/database');
const { sendCallback, getTenantByBppId } = require('./order.service');
const { sellerConfig, toMillis } = require('./liveQuote');
const { inTransaction } = require('./liveOrder');
const { enqueue, registerOutbox, runOutbox } = require('../cottkart/outbox');
const { writeAudit } = require('../settlement.service');
const { ack, nack } = require('../../utils/response');
const { SELLER, makeError } = require('../../utils/ondcErrors');
const { toPaise, toRupees } = require('../../utils/money');
const logger = require('../../utils/logger');

const isId = value => typeof value === 'string' && value.length > 0 && value.length <= 255;

// { currency, value } → paise; NaN when it is there but unusable
const paiseOf = money => (['INR', undefined].includes(money?.currency) ? toPaise(money?.value) ?? NaN : NaN);
// The sum of one figure over the settlements of an order, or null when none of them names it
const sumOf = (order, field) => {
  const named = order.settlements.filter(s => s?.[field] != null);
  return named.length ? named.reduce((sum, s) => sum + paiseOf(s[field]), 0) : null;
};
// What the buyer app says about one order, in paise, or null when it can't be read.
// The amount is what it settles with us; the order total only when it lists no settlements.
const figuresOf = order => {
  if (!isId(order?.id) || !Array.isArray(order.settlements ?? [])) return null;
  const listed = { ...order, settlements: order.settlements ?? [] };
  const figures = {
    amount: sumOf(listed, 'amount') ?? paiseOf(order.amount),
    finder_fee: sumOf(listed, 'commission'), withholding: sumOf(listed, 'withholding_amount'),
    tds: sumOf(listed, 'tds'), tcs: sumOf(listed, 'tcs'),
  };
  return Object.values(figures).every(v => v === null || toPaise(v / 100) !== null) ? figures : null;
};

// source: 'recon' or 'on_recon'
const receive = source => async (req, res) => {
  const { context, message } = req.body || {};
  const refuse = (error, why) => {
    logger.warn(`/${source} refused: ${why}`, { txn: context?.transaction_id, bap_id: context?.bap_id });
    return nack(res, context, makeError(error));
  };
  const orders = message?.orders;
  if (!context?.bap_uri || !isId(context.message_id) || !Array.isArray(orders) || !orders.length || !orders.every(figuresOf)
    || new Set(orders.map(o => o.id)).size !== orders.length) return refuse(SELLER.INVALID_REQUEST, 'unreadable orders or figures');

  try {
    const tenant = await getTenantByBppId(context.bpp_id);
    if (!tenant) throw new Error(`no tenant for ${context.bpp_id}`);
    const [found] = await pool.query(
      `SELECT ondc_order_id, vendor_id FROM ondc_orders WHERE tenant_id = ? AND bap_id = ? AND is_test = 0 AND ondc_order_id IN (?)
       AND NOT (confirm_state <=> 'failed' AND on_confirm IS NULL)`, [tenant.id, context.bap_id, orders.map(o => o.id)]);
    const vendorOf = new Map(found.map(r => [r.ondc_order_id, r.vendor_id]));
    const known = orders.filter(o => vendorOf.has(o.id));
    if (!known.length) return refuse(SELLER.ORDER_NOT_FOUND, 'none of the orders is known');
    if (known.length < orders.length) logger.warn(`/${source} ${context.message_id}: ${orders.length - known.length} unknown order(s)`, { tenant_id: tenant.id });

    await inTransaction(async conn => {
      for (const order of known) {
        const f = figuresOf(order);
        const rupees = paise => (paise === null ? null : toRupees(paise));
        await conn.query(
          `INSERT INTO settlement_reconciliation
             (tenant_id, settlement_id, ondc_order_id, vendor_id, received_amount, finder_fee, withholding, tds, tcs, recon_id, source, accord)
           VALUES (?, (SELECT id FROM settlements WHERE tenant_id = ? AND ondc_order_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE id = settlement_reconciliation.id`,
          [tenant.id, tenant.id, order.id, order.id, vendorOf.get(order.id), rupees(f.amount), rupees(f.finder_fee), rupees(f.withholding),
            rupees(f.tds), rupees(f.tcs), context.message_id, source, source === 'on_recon' && order.recon_accord === false ? 0 : null]);
      }
      await enqueue({ tenantId: tenant.id, kind: 'settlement', ref: context.message_id,
        dedupeKey: crypto.createHash('sha256').update(JSON.stringify([source, context.bap_id, context.message_id])).digest('hex'),
        params: { source, context, orders } }, conn);
    });
  } catch (e) {
    logger.error(`/${source} ${context.message_id} not stored, buyer app must retry: ${e.message}`);
    return nack(res, context, makeError(SELLER.INTERNAL_ERROR));
  }
  await ack(res, context);
  runOutbox().catch(e => logger.error(`outbox run failed: ${e.message}`));
};

const rowsOf = async ({ tenant_id, params }) => {
  const [rows] = await pool.query('SELECT * FROM settlement_reconciliation WHERE tenant_id = ? AND recon_id = ? AND source = ?',
    [tenant_id, params.context.message_id, params.source]);
  return new Map(rows.map(r => [r.ondc_order_id, r]));
};

// B9 for one order. accord becomes 1 only when CottKart matches it and the buyer app did not disagree itself.
const checkOrder = async (client, row, order) => {
  const last = (order.settlements || []).at(-1);
  const number = value => (value === null ? null : Number(value));
  const answer = await client.call('B9', { body: {
    ondc_order_id: row.ondc_order_id, recon_id: row.recon_id, bap_amount: number(row.received_amount), finder_fee: number(row.finder_fee),
    withholding: number(row.withholding), tds: number(row.tds), tcs: number(row.tcs), settlement_ref: last?.settlement_ref_no ?? null,
    settlement_date: Math.floor(toMillis(last?.updated_at) / 1000) || null,
  } });
  const expected = toPaise(answer.cottkart_amount);
  if (typeof answer.matched !== 'boolean' || expected === null) throw new Error(`CottKart B9: no usable answer for ${row.ondc_order_id}`);
  const difference = toPaise(row.received_amount) - expected;
  // Equal amounts that CottKart still doesn't match stay "pending", with accord 0
  const status = answer.matched ? 'matched' : difference < 0 ? 'underpaid' : difference > 0 ? 'overpaid' : 'pending';
  await pool.query('UPDATE settlement_reconciliation SET expected_amount = ?, recon_status = ?, accord = IF(accord = 0, 0, ?) WHERE id = ?',
    [toRupees(expected), status, answer.matched ? 1 : 0, row.id]);
  if (!answer.matched) {
    logger.warn(`recon ${row.recon_id}: order ${row.ondc_order_id} differs by ${toRupees(difference)}`, { tenant_id: row.tenant_id });
    await writeAudit(pool, row.tenant_id, { settlement_id: row.settlement_id, ondc_order_id: row.ondc_order_id, event_type: 'recon_discrepancy_detected',
      new_status: status, details: { recon_id: row.recon_id, expected: toRupees(expected), received: row.received_amount, difference: toRupees(difference) } });
  }
};

// The certified answer (recon_accord true, recon_status "01") for what CottKart matched
const answerFor = (order, row) => {
  if (row?.accord === 1) return { ...order, recon_accord: true, settlements: (order.settlements || []).map(s => ({ ...s, recon_status: '01' })) };
  return {
    ...order, recon_accord: false,
    ...(row ? { counterparty_diff_amount: { currency: 'INR', value: row.difference } } : {}), // none for an order we don't know
    settlements: (order.settlements || []).map(({ recon_status, ...s }) => s),
  };
};

registerOutbox('settlement', {
  // shortcut: one B9 after the other, fine up to some 1,000 orders per message; then split the job
  call: async (job, client) => {
    const rows = await rowsOf(job);
    let failure;
    for (const order of job.params.orders) {
      const row = rows.get(order.id);
      if (!row || row.expected_amount !== null) continue; // unknown order, or answered in an earlier try
      try {
        await checkOrder(client, row, order);
      } catch (e) {
        failure = e;
        if (e.retryable !== false || e.status === 429) break;
      }
    }
    if (failure) throw failure;
  },
  onDone: async job => {
    const { source, context, orders } = job.params;
    if (source !== 'recon') return;
    const rows = await rowsOf(job);
    // The reconciliation context has no core_version, country or city: named here so that sendCallback adds none
    const { core_version, country, city } = context;
    const answer = await sendCallback(context.bap_uri, 'on_recon', { ...context, core_version, country, city },
      { orders: orders.map(o => answerFor(o, rows.get(o.id))) }, await sellerConfig(job.tenant_id));
    if (answer.acked) return;
    const refused = (answer.nackCode || answer.message?.ack?.status === 'NACK') && answer.nackCode !== '23001' && !(answer.httpStatus >= 500);
    throw Object.assign(new Error(`on_recon not accepted [${answer.nackCode || answer.httpStatus || 'no answer'}]`), refused ? { retryable: false } : {});
  },
});

module.exports = { handleLiveRecon: receive('recon'), handleLiveOnRecon: receive('on_recon') };
