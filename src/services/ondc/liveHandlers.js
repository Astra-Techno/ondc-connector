// What the ONDC endpoints do for a live order. The messages come from the certified builders, which the
// controller passes in; this replaces their sample values with what was agreed and what CottKart says.
const { pool } = require('../../config/database');
const { cottkartClient } = require('../cottkart/client');
const { sendCallback, findOrder, getTenantByBppId } = require('./order.service');
const { STATUS, toStatus } = require('./statusMap');
const quotes = require('./liveQuote');
const orders = require('./liveOrder');
const { splitOrder, addRest, wholeOrder } = require('./orderParts');
const { loadOrder, buildRto, answerBuyer } = require('./orderEvents');
const { liveUpdate } = require('./liveUpdate');
const { ack, nack } = require('../../utils/response');
const { SELLER, makeError } = require('../../utils/ondcErrors');
const logger = require('../../utils/logger');

// Puts the terms of our on_confirm (agreed) and the tracking and invoice links of the stored order (row)
// in an order message made by a certified builder.
const applyAgreedTerms = (payload, agreed, row = {}) => {
  payload.payment = { ...agreed.payment, status: payload.payment.status };
  if (payload.tags) payload.tags = agreed.tags;
  if (row.invoice_url) payload.documents = [{ url: row.invoice_url, label: 'Invoice' }];
  else delete payload.documents;
  for (const f of payload.fulfillments || []) {
    const confirmed = agreed.fulfillments.find(a => a.id === f.id && a.type === f.type);
    if (!confirmed) continue;
    f['@ondc/org/TAT'] = confirmed['@ondc/org/TAT'];
    for (const end of ['start', 'end']) if (f[end] && confirmed[end]?.time) f[end].time = confirmed[end].time;
    if (f.start) delete f.start.instructions;
    if (row.tracking_url) {
      f.tracking = true;
      f.tags = [...(f.tags || []).filter(t => t.code !== 'tracking'), { code: 'tracking', list: [
        { code: 'gps_enabled', value: 'no' }, { code: 'url_enabled', value: 'yes' }, { code: 'url', value: row.tracking_url }] }];
    }
  }
  return payload;
};

const gpsText = gps => (typeof gps === 'string' ? gps : `${gps.lat},${gps.lng}`);

// Asks CottKart to hold the order (B2) → { cottkartOrderId, holdExpiresAt } or { refused: reason }. Throws when it can't answer.
const holdOrder = async (tenantId, context, order, { vendor, lines, agreed, fee }) => {
  const to = order.fulfillments?.[0]?.end;
  const total = Number(agreed.quote.price.value);
  const client = await cottkartClient(tenantId);
  const answer = await client.call('B2', { body: {
    ondc_order_id: order.id, ondc_transaction_id: context.transaction_id, bap_id: context.bap_id, quote_id: agreed.quote_id,
    vendor_id: vendor.external_vendor_id, items: quotes.cottkartItems(lines), quote_total: total, billing: order.billing,
    shipping: {
      name: to?.person?.name || to?.location?.address?.name || order.billing?.name,
      phone: to?.contact?.phone || order.billing?.phone, email: to?.contact?.email || order.billing?.email,
      address: to?.location?.address, pincode: to?.location?.address?.area_code, gps: to?.location?.gps,
    },
    payment: { type: quotes.paymentType(order), status: order.payment?.status, amount: total,
      bap_txn_id: order.payment?.params?.transaction_id, collected_by: 'BAP' },
    fees: { finder_fee_pct: fee.percent, finder_fee_amount: fee.rupees },
    created_at: Math.floor((Date.parse(order.created_at) || Date.now()) / 1000),
  } });
  // "confirmed": an earlier try already went all the way
  if (['on_hold', 'confirmed'].includes(answer.status) && answer.cottkart_order_id) {
    return { cottkartOrderId: answer.cottkart_order_id,
      holdExpiresAt: answer.hold_expires_at ? Math.floor(quotes.toMillis(answer.hold_expires_at) / 1000) : null };
  }
  if (!answer.status) throw new Error('CottKart B2: an answer without a status');
  return { refused: `CottKart: ${answer.status} ${answer.reject_reason || ''}`.trim() };
};

const required = names => {
  const missing = names.filter(n => !process.env[n]);
  if (missing.length) throw new Error(`not set: ${missing.join(', ')}`);
  return process.env;
};

// For calls about the seller, not an order: the message is made first, so a failure can still be a NACK
const reply = async (req, res, action, build, failure = SELLER.INTERNAL_ERROR) => {
  const { context } = req.body;
  let tenant, message;
  try {
    tenant = await getTenantByBppId(context?.bpp_id);
    if (!tenant) throw new Error('no active tenant');
    message = await build(tenant);
  } catch (e) {
    logger.error(`${action} not sent: ${e.message}`);
    return nack(res, context, makeError(failure));
  }
  if (message.error) return nack(res, context, message.error);
  await ack(res, context);
  await sendCallback(context.bap_uri, action, context, message, tenant).catch(e => logger.error(`${action} failed: ${e.message}`));
};

const createLiveHandlers = ({ normalizeOrderItems, buildFulfillmentWithLocation, buildConfirmTags, stripBreakupItemQuantity,
  buildStatusPayload, saveONDCOrder }) => {

  const buildConfirmation = (order, { vendor, agreed, feeFields, bank }) => {
    const now = new Date().toISOString();
    const terms = (order.tags || []).find(t => t.code === 'bap_terms')?.list || [];
    const term = code => terms.find(l => l.code === code)?.value;
    const tags = buildConfirmTags(vendor, { bap_static_terms: term('static_terms'), bap_tax_number: term('tax_number') })
      // The builder has sample buyer-app terms: repeat only what the buyer app sent
      .map(t => (t.code === 'bap_terms' ? { ...t, list: t.list.filter(l => term(l.code)) } : t))
      .filter(t => t.list.length);
    return { order: {
      id: order.id,
      state: 'Created',
      provider: order.provider,
      items: order.items,
      billing: order.billing,
      fulfillments: (order.fulfillments || []).map(f => {
        const built = buildFulfillmentWithLocation(f, vendor, 'Pending', now);
        quotes.setTimes(built, agreed.terms);
        return built;
      }),
      quote: stripBreakupItemQuantity(agreed.quote),
      payment: { ...order.payment, ...feeFields, '@ondc/org/settlement_details': bank,
        status: order.payment?.type === 'ON-FULFILLMENT' ? 'NOT-PAID' : 'PAID' },
      tags,
      created_at: order.created_at || now,
      updated_at: order.updated_at || now,
    } };
  };

  // The order as it stands. stored: from loadOrder, or from findOrder while it is not confirmed yet.
  const currentOrder = stored => {
    const { row, vendor } = stored;
    if (row.status.startsWith('rto_')) return buildRto(stored, row.status);
    if (!row.on_confirm) return { id: row.ondc_order_id, state: STATUS.created.order };
    const { order: state, fulfillment } = STATUS[toStatus(row.status)];
    const agreed = row.on_confirm.order;
    const { order, rest } = splitOrder(wholeOrder(stored));
    const payload = buildStatusPayload(row.ondc_order_id, order, fulfillment, state, quotes.liveVendor(vendor));
    return addRest(applyAgreedTerms(payload, agreed, row), rest);
  };

  // True when there is nothing more to do: the order is unknown, someone else's or was refused (30018), or the
  // buyer app has not accepted on_confirm yet (current state + 31003). action: the callback to answer with.
  const answeredEarly = async (action, orderId, context, res) => {
    const tenant = await getTenantByBppId(context?.bpp_id);
    const stored = orderId && tenant ? await findOrder(orderId, tenant.id) : null;
    if (!stored || stored.row.bap_id !== context?.bap_id || orders.wasRefused(stored.row)) {
      nack(res, context, makeError(SELLER.ORDER_NOT_FOUND));
      return true;
    }
    if (!orders.isConfirming(stored.row)) return false;
    await ack(res, context);
    try {
      await sendCallback(context.bap_uri, action, context,
        { order: currentOrder(stored), error: makeError(SELLER.ORDER_PROCESSING) }, await quotes.sellerConfig(stored.row.tenant_id));
    } catch (e) {
      logger.error(`${action} for ${orderId} failed: ${e.message}`);
    }
    return true;
  };

  // What a repeated /confirm gets, or null to carry on with the order
  const answerRepeated = (row, tenantId, context, config) => {
    if (row.is_test || row.tenant_id !== tenantId || row.bap_id !== context.bap_id || row.transaction_id !== context.transaction_id) {
      return { error: makeError(SELLER.ORDER_VALIDATION_FAILURE, 'Order id already used') };
    }
    if (row.confirm_state === 'validating') return null; // stopped halfway, or still running: asking for the hold again is safe
    if (orders.wasRefused(row)) return { error: makeError(SELLER.ORDER_NOT_FOUND) };
    const message = row.on_confirm;
    if (row.confirm_state === 'failed' || (row.confirm_state === 'awaiting_ack' && row.status === 'cancelled')) {
      message.order.state = STATUS.cancelled.order;
      for (const f of message.order.fulfillments) f.state = { descriptor: { code: STATUS.cancelled.fulfillment } };
    }
    return { message, config };
  };

  // Everything before the ACK → { error } to refuse, { message, config } to send, or {} when another request sends it
  const takeOrder = async (context, order, body) => {
    if (!order.id) return { error: makeError(SELLER.INVALID_REQUEST, 'order.id is missing') };
    const tenant = await getTenantByBppId(context.bpp_id);
    if (!tenant) throw new Error(`no tenant for ${context.bpp_id}`);
    const config = await quotes.sellerConfig(tenant.id);

    const known = await findOrder(order.id);
    let repeated = known && answerRepeated(known.row, tenant.id, context, config);
    if (repeated) return repeated;

    const checked = await quotes.checkConfirm(context, tenant.id, order);
    if (checked.error) return { error: checked.error };
    order.payment = { ...order.payment, ...checked.feeFields }; // the settlement job reads the fee from here
    if (!known) {
      try {
        await saveONDCOrder(tenant.id, { ...body, context, message: { ...body.message, order } }, { vendorId: checked.vendor.id, live: true });
      } catch (e) {
        if (e.code !== 'ER_DUP_ENTRY') throw e;
        repeated = answerRepeated((await findOrder(order.id)).row, tenant.id, context, config);
        if (repeated) return repeated;
      }
    }

    const held = await holdOrder(tenant.id, context, order, checked);
    if (held.refused) {
      if (await orders.refuseOrder(order.id, held.refused)) return { error: makeError(SELLER.ORDER_VALIDATION_FAILURE) };
    } else {
      const message = buildConfirmation(order, checked);
      if (await orders.saveHold(order.id, { ...held, quoteId: checked.agreed.quote_id, message })) return { message, config };
    }
    // Another /confirm for this order was faster, and sends the on_confirm
    const { row } = await findOrder(order.id);
    return orders.wasRefused(row) ? { error: makeError(SELLER.ORDER_NOT_FOUND) } : {};
  };

  return {
    quoteLiveOrder: quotes.quoteLiveOrder,
    liveVendor: quotes.liveVendor,
    cancelAtCottkart: orders.cancelAtCottkart,
    saveBuyerCancel: orders.saveBuyerCancel,
    answerBuyer,
    currentItems: row => splitOrder(wholeOrder({ row })).order.items,
    update: (req, res) => liveUpdate(answeredEarly, req, res),
    applyAgreedTerms,
    currentOrder,
    answeredEarly,

    // Plan §6.2
    async confirm(req, res) {
      const body = structuredClone(req.body);
      const context = body.context || {};
      const incoming = body.message?.order || {};
      const order = { ...incoming, items: normalizeOrderItems(incoming.items, incoming.provider) };
      let outcome;
      try {
        outcome = await takeOrder(context, order, body);
      } catch (e) {
        // The buyer app repeats /confirm; every step above can be repeated
        logger.error(`/confirm ${order.id} failed, buyer app must retry: ${e.message}`);
        return nack(res, context, makeError(SELLER.INTERNAL_ERROR));
      }
      if (outcome.error) {
        logger.warn(`/confirm ${order.id} refused: ${outcome.error.code} ${outcome.error.message}`);
        return nack(res, context, outcome.error);
      }
      await ack(res, context);
      if (!outcome.message) return;
      await orders.sendOnConfirm(order.id, context, outcome.message, outcome.config)
        .catch(e => logger.error(`on_confirm of ${order.id} not finished, resumeConfirms takes over: ${e.message}`));
    },

    async status(req, res) {
      const { context, message } = req.body;
      const orderId = message?.order_id;
      try {
        if (await answeredEarly('on_status', orderId, context, res)) return;
      } catch (e) {
        logger.error(`/status ${orderId} failed: ${e.message}`);
        return nack(res, context, makeError(SELLER.INTERNAL_ERROR));
      }
      await ack(res, context);
      try {
        const stored = await findOrder(orderId);
        if (await orders.needsRefresh(stored.row)) {
          await orders.refreshOrder(stored.row)
            .catch(e => logger.warn(`order ${orderId}: CottKart not asked, answering from our own data: ${e.message}`));
        }
        await sendCallback(context.bap_uri, 'on_status', context, { order: currentOrder(await loadOrder(orderId)) }, await quotes.sellerConfig(stored.row.tenant_id));
      } catch (e) {
        logger.error(`/status ${orderId} processing failed: ${e.message}`);
      }
    },

    async track(req, res) {
      const { context, message } = req.body;
      const orderId = message?.order_id;
      let row, shipment, url;
      try {
        if (await answeredEarly('on_track', orderId, context, res)) return;
        ({ row } = await findOrder(orderId));
        url = row.tracking_url;
        if (!orders.TERMINAL.includes(row.status) && (!url || await orders.needsRefresh(row))) {
          try {
            shipment = await (await cottkartClient(row.tenant_id)).call('B4', { params: { id: row.cottkart_order_id } });
          } catch (e) {
            if (!url) throw e;
            logger.warn(`tracking of ${orderId} not refreshed: ${e.message}`);
          }
          if (shipment?.tracking_url && shipment.tracking_url !== url) {
            url = shipment.tracking_url;
            await pool.query('UPDATE ondc_orders SET tracking_url = ? WHERE id = ?', [url, row.id]);
          }
        }
      } catch (e) {
        logger.error(`/track ${orderId} failed: ${e.message}`);
        return nack(res, context, makeError(SELLER.INTERNAL_ERROR));
      }
      if (!url) return nack(res, context, makeError(SELLER.TRACKING_NOT_ENABLED));
      await ack(res, context);
      const moving = ['shipped', 'in_transit', 'out_for_delivery'].includes(row.status);
      try {
        const seenAt = shipment?.gps && new Date(quotes.toMillis(shipment.updated_at) || Date.now()).toISOString();
        await sendCallback(context.bap_uri, 'on_track', context, { tracking: {
          id: orderId, url, status: moving ? 'active' : 'inactive',
          // Only where the courier really is
          ...(moving && shipment?.gps ? { location: { gps: gpsText(shipment.gps), updated_at: seenAt, time: { timestamp: seenAt } } } : {}),
        } }, await quotes.sellerConfig(row.tenant_id));
      } catch (e) {
        logger.error(`/track ${orderId} processing failed: ${e.message}`);
      }
    },

    support: (req, res) => reply(req, res, 'on_support', () => {
      const env = required(['SUPPORT_PHONE', 'SUPPORT_EMAIL']);
      return { support: { ref_id: req.body.message?.ref_id, callback_phone: env.SUPPORT_PHONE, email: env.SUPPORT_EMAIL } };
    }, SELLER.SUPPORT_UNAVAILABLE),

    info: (req, res) => reply(req, res, 'on_info', () => {
      const env = required(['INFO_GST_LEGAL_NAME', 'INFO_GST_ADDRESS', 'INFO_GST_NO', 'INFO_PAN_NAME', 'INFO_PAN_NO', 'INFO_DATE_OF_INCORP',
        'INFO_SIGNATORY_NAME', 'INFO_SIGNATORY_ADDRESS', 'SUPPORT_EMAIL', 'SUPPORT_PHONE', 'INFO_BANK_ACCOUNT', 'INFO_BANK_IFSC',
        'INFO_BANK_BENEFICIARY', 'INFO_BANK_NAME', 'INFO_BANK_BRANCH']);
      const city = [env.ONDC_CITY_CODE, req.body.context.city].find(c => c && c !== '*');
      if (!city) throw new Error('not set: ONDC_CITY_CODE');
      return { info: { type: 'SELLER_NP', entity: {
        gst: { legal_entity_name: env.INFO_GST_LEGAL_NAME, business_address: env.INFO_GST_ADDRESS, city_code: [city], gst_no: env.INFO_GST_NO },
        pan: { name_as_per_pan: env.INFO_PAN_NAME, pan_no: env.INFO_PAN_NO, date_of_incorporation: env.INFO_DATE_OF_INCORP },
        name_of_authorised_signatory: env.INFO_SIGNATORY_NAME,
        address_of_authorised_signatory: env.INFO_SIGNATORY_ADDRESS,
        email_id: env.SUPPORT_EMAIL,
        mobile_no: Number(env.SUPPORT_PHONE.replace(/\D/g, '').slice(-10)),
        country: 'IND',
        bank_details: { account_no: env.INFO_BANK_ACCOUNT, ifsc_code: env.INFO_BANK_IFSC, beneficiary_name: env.INFO_BANK_BENEFICIARY,
          bank_name: env.INFO_BANK_NAME, branch_name: env.INFO_BANK_BRANCH },
      } } };
    }),

    rating: (req, res) => reply(req, res, 'on_rating', async tenant => {
      const { context, message = {} } = req.body;
      const value = [undefined, null, ''].includes(message.value) ? NaN : Number(message.value);
      if (!(value >= 0 && value <= 5)) return { error: makeError(SELLER.INVALID_RATING) };
      const what = [tenant.id, context.bap_id, context.transaction_id, message.rating_category ?? null, message.id ?? null];
      // The same buyer rating the same thing again replaces the rating
      const [known] = await pool.query(
        `UPDATE ondc_ratings SET value = ?, raw_payload = ? WHERE tenant_id = ? AND bap_id <=> ? AND transaction_id <=> ?
         AND rating_category <=> ? AND rated_id <=> ?`, [value, JSON.stringify(message), ...what]);
      if (!known.affectedRows) {
        await pool.query(
          'INSERT INTO ondc_ratings (tenant_id, bap_id, transaction_id, rating_category, rated_id, value, raw_payload) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [...what, value, JSON.stringify(message)]);
      }
      return {}; // we have no feedback form to link to
    }),
  };
};

module.exports = { createLiveHandlers, applyAgreedTerms, required };
