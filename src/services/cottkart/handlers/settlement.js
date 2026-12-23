const { onEvent, permanentError } = require('../events');
const { liveOrderId } = require('./order');
const { recordRefund, tellListeners } = require('../../ondc/refunds');
const { settleOrder, recordPayout } = require('../../settlement.service');
const { emitTenantEvent } = require('../../tenantWebhooks');
const { toMillis } = require('../../ondc/liveQuote');
const { toPaise, toRupees } = require('../../../utils/money');

// W10
onEvent('refund.processed', async (data, { tenantId, event_id }) => {
  const id = await liveOrderId(data, tenantId);
  const amount = toPaise(data.amount);
  if (!(amount > 0)) throw permanentError(`Order ${id}: refund without a usable amount`);
  const about = data.return_request_id ?? data.complaint_id ?? data.ondc_issue_id ?? null;
  const refund = await recordRefund({ about: about && String(about).slice(0, 100), tenant_id: tenantId, ondc_order_id: id, event_id, amount: toRupees(amount), utr: data.utr || null, reason: data.reason || null });
  await settleOrder(tenantId, id);
  await tellListeners(refund, data);
});

// W11. One order that fails doesn't stop the others; repeating the ones that worked changes nothing.
onEvent('settlement.paid', async (data, { tenantId, occurred_at }) => {
  const paidAt = new Date(toMillis(data.paid_at ?? occurred_at));
  if (!data.payout_id || !data.orders?.length || Number.isNaN(paidAt.getTime())) throw permanentError('settlement.paid: payout_id, orders or paid_at is missing');
  const payoutId = String(data.payout_id), utr = data.utr || null;
  const failed = [];
  for (const order of data.orders) {
    try {
      const id = await liveOrderId({ ondc_order_id: order.ondc_order_id }, tenantId);
      const paidAmount = toPaise(order.amount);
      if (paidAmount === null) throw new Error(`no usable amount for ${id}`);
      if (paidAmount < 0) throw permanentError(`${id}: a payout of ${toRupees(paidAmount)} can't be negative`);
      await recordPayout(tenantId, id, { payoutId, paidAmount, utr, paidAt });
      emitTenantEvent(tenantId, 'payment.received', { ondc_order_id: id, amount: toRupees(paidAmount), payout_id: payoutId, utr, paid_at: paidAt.toISOString() });
    } catch (e) { failed.push(e); }
  }
  if (failed.length) throw Object.assign(new Error(failed.map(e => e.message).join('; ')), { permanent: failed.every(e => e.permanent) });
});
