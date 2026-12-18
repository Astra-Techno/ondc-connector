const { v4: uuidv4 } = require('uuid');
const fs   = require('fs');
const path = require('path');
const { pool } = require('../../config/database');
const logger = require('../../utils/logger');
const { createAuthHeader } = require('../../utils/crypto');
const { postOutside } = require('../../utils/postOutside');
const { pushTxnLog } = require('./logPublisher.service');
const { toStatus, canMove } = require('./statusMap');
const { isCertificationContext } = require('./workflowPolicy');
const { emitTenantEvent } = require('../tenantWebhooks');

// Workbench debug logger for outbound callbacks — appends to logs/workbench.log
const wbLogFile = path.join(__dirname, '..', '..', '..', 'logs', 'workbench.log');
const WORKBENCH_BAP_ID = process.env.WORKBENCH_BAP_ID || 'workbench.ondc.tech';
const logWorkbenchOutbound = (callbackUrl, action, payload, responseData, error) => {
  try {
    if (payload?.context?.bap_id !== WORKBENCH_BAP_ID || !isCertificationContext(payload.context)) return;
    let entry = `\n${'='.repeat(80)}\n`;
    entry += `[${new Date().toISOString()}] OUT — ${action}\n`;
    entry += `${'='.repeat(80)}\n`;
    entry += `request_url: ${callbackUrl}\n`;
    entry += `request_payload:\n${JSON.stringify(payload, null, 2)}\n`;
    entry += `request_response:\n${JSON.stringify(responseData || null, null, 2)}\n`;
    if (error) entry += `error: ${error}\n`;
    fs.appendFileSync(wbLogFile, entry);
  } catch (e) {
    logger.warn(`Workbench log write failed: ${e.message}`);
  }
};

const DELIVERY_CHARGE = 30;

// Merge tenant DB config with .env fallbacks (signing keys often live in env only)
const resolveOndcConfig = (tenant) => ({
  tenant_id:          tenant?.tenant_id || tenant?.id,
  subscriber_id:      tenant?.subscriber_id      || process.env.ONDC_SUBSCRIBER_ID,
  subscriber_url:     tenant?.subscriber_url     || process.env.ONDC_SUBSCRIBER_URL,
  signing_private_key: tenant?.signing_private_key || process.env.ONDC_SIGNING_PRIVATE_KEY,
  unique_key_id:      tenant?.unique_key_id      || process.env.ONDC_UNIQUE_KEY_ID,
});

const buildCallbackUrl = (bapUri, action) => {
  if (!bapUri) return null;
  return `${bapUri.replace(/\/+$/, '')}/${action}`;
};

// Build ONDC quote from selected items
// Returns { quote, outOfStockItems, unknownItems } — arrays of item IDs (unknown ones are also out of stock)
// With a vendorId (live orders) only that vendor's active products count
const buildQuote = async (items, tenantId, vendorId = null) => {
  const productIds = items.map(item => item.id);

  if (!productIds.length) {
    return {
      quote: {
        price: { currency: 'INR', value: String(DELIVERY_CHARGE) },
        breakup: [{
          title: 'Delivery charges',
          '@ondc/org/item_id': 'f1',
          '@ondc/org/title_type': 'delivery',
          price: { currency: 'INR', value: String(DELIVERY_CHARGE) },
        }],
        ttl: 'P1D',
      },
      outOfStockItems: [],
      unknownItems: [],
    };
  }

  const [products] = await pool.query(
    `SELECT external_product_id, name, price, stock FROM products
     WHERE tenant_id = ? AND external_product_id IN (?)${vendorId ? ' AND vendor_id = ? AND is_active = 1' : ''}`,
    [tenantId, productIds, ...(vendorId ? [vendorId] : [])]
  );

  const productMap = {};
  for (const p of products) productMap[p.external_product_id] = p;

  let itemTotal = 0;
  const breakup = [];
  const outOfStockItems = [];

  for (const item of items) {
    const product = productMap[item.id];
    const qty = item.quantity?.count || 1;
    if (!product || product.stock < qty) {
      outOfStockItems.push(item.id);
      continue;
    }
    const price = parseFloat(product.price);
    const lineTotal = price * qty;
    itemTotal += lineTotal;
    breakup.push({
      title: product.name,
      '@ondc/org/item_id': String(item.id),
      '@ondc/org/item_quantity': { count: qty },
      '@ondc/org/title_type': 'item',
      price: { currency: 'INR', value: lineTotal.toFixed(2) },
      item: {
        quantity: {
          available: { count: product.stock > 0 ? '99' : '0' },
          maximum:   { count: product.stock > 0 ? '99' : '0' },
        },
        price: { currency: 'INR', value: price.toFixed(2) },
      },
    });
    // Contract v1.2.0: item-level tax breakup required (even if 0)
    breakup.push({
      title: 'Tax',
      '@ondc/org/item_id': String(item.id),
      '@ondc/org/title_type': 'tax',
      price: { currency: 'INR', value: '0.00' },
    });
  }

  breakup.push({
    title: 'Delivery charges',
    '@ondc/org/item_id': 'f1',
    '@ondc/org/title_type': 'delivery',
    price: { currency: 'INR', value: String(DELIVERY_CHARGE) },
  });

  // Contract v1.2.0: fulfillment-level tax on delivery charges (required if non-zero)
  const deliveryTax = (DELIVERY_CHARGE * 0.18);
  breakup.push({
    title: 'Tax',
    '@ondc/org/item_id': 'f1',
    '@ondc/org/title_type': 'tax',
    price: { currency: 'INR', value: deliveryTax.toFixed(2) },
    item: {
      tags: [{ code: 'quote', list: [{ code: 'type', value: 'fulfillment' }] }],
    },
  });

  // Packing charges (contract shows this as a separate line)
  const packingCharge = 25;
  breakup.push({
    title: 'Packing charges',
    '@ondc/org/item_id': 'f1',
    '@ondc/org/title_type': 'packing',
    price: { currency: 'INR', value: packingCharge.toFixed(2) },
  });

  // Convenience fee (contract shows misc line)
  breakup.push({
    title: 'Convenience Fee',
    '@ondc/org/item_id': 'f1',
    '@ondc/org/title_type': 'misc',
    price: { currency: 'INR', value: '0.00' },
  });

  const total = (itemTotal + DELIVERY_CHARGE + deliveryTax + packingCharge).toFixed(2);
  return {
    quote: { price: { currency: 'INR', value: total }, breakup, ttl: 'P1D' },
    outOfStockItems,
    unknownItems: productIds.filter(id => !productMap[id]),
  };
};

// Build a full ONDC order object
const buildOrderObject = (context, message, state, quote, ondcConfig) => {
  const order = message?.order || {};
  return {
    id: order.id || uuidv4(),
    state,
    provider: order.provider,
    items: order.items,
    billing: order.billing,
    fulfillments: (order.fulfillments || []).map(f => ({
      ...f,
      state: { descriptor: { code: state } },
    })),
    quote: quote || order.quote,
    payment: order.payment,
    created_at: order.created_at || new Date().toISOString(),
    updated_at: order.updated_at || new Date().toISOString(),
  };
};

// Get tenant + ONDC config matching a given bpp_id (or first active tenant)
const getTenantByBppId = async (bppId) => {
  const baseQuery = `
    SELECT t.*, oc.id as ondc_config_id,
           oc.subscriber_id, oc.subscriber_url,
           oc.signing_private_key, oc.unique_key_id, oc.ondc_env
    FROM tenants t
    JOIN tenant_ondc_config oc ON oc.tenant_id = t.id
    WHERE t.status = 'active' AND oc.is_active = 1
  `;

  if (bppId) {
    const [rows] = await pool.query(`${baseQuery} AND oc.subscriber_id = ? LIMIT 1`, [bppId]);
    if (rows.length) return { ...rows[0], tenant_id: rows[0].id };
  }

  // An unknown seller id is only ours when there is one tenant; with more it must not reach the wrong one
  const [fallback] = await pool.query(`${baseQuery} ORDER BY t.id LIMIT 2`);
  return fallback.length && (!bppId || fallback.length === 1) ? { ...fallback[0], tenant_id: fallback[0].id } : null;
};

// Send async callback to BAP with retry (3 attempts, exponential backoff).
// Returns the buyer app's answer plus { acked, nackCode, httpStatus }:
//   ACK → acked:true | NACK → acked:false + nackCode | no answer → acked:false + httpStatus null
const sendCallback = async (bapUri, action, context, message, ondcConfig, retries = 3, extraHeaders = {}) => {
  const config = resolveOndcConfig(ondcConfig);
  const callbackUrl = buildCallbackUrl(bapUri, action);

  if (!callbackUrl) {
    logger.error(`sendCallback: no bap_uri for ${action}`, { txn: context?.transaction_id });
    return { acked: false, nackCode: null, httpStatus: null };
  }

  if (!config.signing_private_key) {
    logger.error(`sendCallback: no signing key for ${action} — callback will likely be rejected`);
  }

  // Warn if context is missing required fields (helps debug Pramaan empty-context issues)
  if (!context?.domain) {
    logger.warn(`sendCallback: context missing domain for ${action}`, {
      contextKeys: Object.keys(context || {}),
      txn: context?.transaction_id,
      bapUri,
    });
  }

  // Extract error from message to top-level (ONDC spec: error is a sibling of context/message)
  const { error: topLevelError, ...messageBody } = message || {};
  const payload = {
    context: {
      // Defaults for required ONDC context fields (safety net if context is incomplete)
      domain:       'ONDC:RET10',
      country:      'IND',
      city:         'std:080',
      core_version: '1.2.0',
      // Spread incoming context (overrides defaults with actual values)
      ...context,
      // Always override these with current values
      action,
      bpp_id:     config.subscriber_id,
      bpp_uri:    config.subscriber_url,
      timestamp:  new Date().toISOString(),
      // Preserve original message_id for on_action callbacks (Pramaan #1049 requires matching message_id)
      message_id: context?.message_id || uuidv4(),
      ttl:        'PT30S',
    },
    message: messageBody,
    ...(topLevelError ? { error: topLevelError } : {}),
  };

  // Log outbound transaction; the row id is used to record the answer on exactly this row
  // (none for the registry crawler: it searches all day and would fill the table with catalogs)
  let logId = null;
  const toCrawler = action === 'on_search' && /(^|\.)gcr\.ondc\.org$/.test(context?.bap_id || '');
  if (!toCrawler) try {
    const [inserted] = await pool.query(
      `INSERT INTO ondc_transactions
         (tenant_id, action, direction, transaction_id, message_id, bap_id, request_payload, status)
       VALUES (?, ?, 'outbound', ?, ?, ?, ?, 'pending')`,
      [
        config.tenant_id,
        action,
        context?.transaction_id,
        payload.context.message_id,
        context?.bap_id,
        JSON.stringify(payload),
      ]
    );
    logId = inserted.insertId;
  } catch (e) {
    logger.warn(`Transaction log insert failed: ${e.message}`);
  }
  const logAnswer = (status, answer, errorMessage = null) => {
    if (!logId) return;
    pool.query(
      'UPDATE ondc_transactions SET status = ?, response_payload = ?, error_message = ? WHERE id = ?',
      [status, answer === undefined ? null : JSON.stringify(answer), errorMessage, logId]
    ).catch(e => logger.warn(`Transaction log update failed: ${e.message}`));
  };

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const headers = { 'Content-Type': 'application/json', ...extraHeaders };
      try {
        if (config.signing_private_key) {
          headers['Authorization'] = createAuthHeader(
            config.signing_private_key,
            config.subscriber_id,
            config.unique_key_id,
            payload
          );
        }
      } catch (e) {
        logger.error(`Auth header failed for ${action}:`, e.message);
      }

      const response = await postOutside(callbackUrl, payload, { headers, timeout: 30000 });
      logger.info(`${action} → ${callbackUrl} [${response.status}]`, {
        txn: payload.context?.transaction_id,
        contextKeys: Object.keys(payload.context || {}),
        hasOrder: !!payload.message?.order,
        ack: response.data?.message?.ack?.status,
      });
      logWorkbenchOutbound(callbackUrl, action, payload, response.data, null);

      pushTxnLog(action, payload).catch(() => {});

      const ackStatus = response.data?.message?.ack?.status;
      const nackCode = ackStatus === 'NACK'
        ? String(response.data?.error?.code || response.data?.message?.error?.code || '') || null
        : null;
      if (ackStatus === 'NACK') {
        logger.warn(`${action} was NACKed by ${context?.bap_id} [${nackCode || 'no code'}]`, { txn: context?.transaction_id });
      }
      logAnswer(ackStatus === 'NACK' ? 'failed' : 'success', response.data, ackStatus === 'NACK' ? `NACK ${nackCode || ''}`.trim() : null);

      return { ...response.data, acked: ackStatus === 'ACK', nackCode, httpStatus: response.status };
    } catch (err) {
      const status = err.response?.status;
      const detail = err.response?.data ? JSON.stringify(err.response.data).slice(0, 200) : err.message;
      // The answer may repeat buyer data, so it goes to ondc_transactions only
      const code = err.response?.data?.error?.code || err.response?.data?.message?.error?.code;
      const reason = `${err.message}${code ? `, code ${String(code).slice(0, 20)}` : ''}`;
      logger.warn(`${action} attempt ${attempt}/${retries} failed [${status || 'no-response'}]: ${reason}`);
      if (attempt < retries) {
        await new Promise(r => setTimeout(r, 1000 * attempt));
      } else {
        logger.error(`${action} callback failed after ${retries} attempts → ${callbackUrl} [${status || 'no-response'}]: ${reason}`);
        logWorkbenchOutbound(callbackUrl, action, payload, err.response?.data, detail);
        // Push to N.O. even on HTTP failure — Pramaan may verify via N.O. logs
        pushTxnLog(action, payload).catch(() => {});
        logAnswer('failed', err.response?.data, detail);
        return {
          acked: false,
          nackCode: String(err.response?.data?.error?.code || err.response?.data?.message?.error?.code || '') || null,
          httpStatus: status || null,
        };
      }
    }
  }
};

// A stored order with its vendor, or null. With a tenantId, only an order of that tenant.
const findOrder = async (ondcOrderId, tenantId = null) => {
  const [[row]] = await pool.query('SELECT * FROM ondc_orders WHERE ondc_order_id = ? AND (? IS NULL OR tenant_id = ?)', [ondcOrderId, tenantId, tenantId]);
  if (!row) return null;
  const [[vendor]] = await pool.query('SELECT * FROM vendors WHERE id = ?', [row.vendor_id]);
  return { row, vendor: vendor || null };
};

// Kept so the same answer can be repeated, and so later callbacks use the agreed quote
const saveConfirmation = (ondcOrderId, message) =>
  pool.query('UPDATE ondc_orders SET on_confirm = ? WHERE ondc_order_id = ?', [JSON.stringify(message), ondcOrderId]);

const STATUS_TIMESTAMP = { shipped: 'shipped_at', delivered: 'delivered_at', cancelled: 'cancelled_at', rto_initiated: 'cancelled_at' };

// The only way an order changes status. Moves forward only (statusMap.canMove) and records who did it.
// callback: true also records, in the same transaction, that the buyer app must be told (orderEvents.js sends it).
// callback: { message_id } does too, as the answer to that request.
// Returns { found, changed, from, to }.
const updateOrderStatus = async (ondcOrderId, newStatus, { source = 'ondc', detail = null, tenantId = null, callback = false } = {}) => {
  const to = toStatus(newStatus);
  if (!to) throw new Error(`Unknown order status: ${newStatus}`);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[row]] = await conn.query(
      'SELECT id, status, tenant_id, transaction_id, is_test, cancel_reason_code, cancelled_by FROM ondc_orders WHERE ondc_order_id = ? AND (? IS NULL OR tenant_id = ?) FOR UPDATE',
      [ondcOrderId, tenantId, tenantId]
    );
    const from = toStatus(row?.status) || 'confirmed';
    if (!row || !canMove(from, to)) {
      await conn.rollback();
      if (row && from !== to) logger.warn(`Order ${ondcOrderId}: ${from} → ${to} refused (${source})`);
      return { found: !!row, changed: false, from, to };
    }
    const stamp = STATUS_TIMESTAMP[to] ? `, ${STATUS_TIMESTAMP[to]} = NOW()` : '';
    await conn.query(`UPDATE ondc_orders SET status = ?, updated_at = NOW()${stamp} WHERE id = ?`, [to, row.id]);
    await conn.query(
      'INSERT INTO ondc_order_events (ondc_order_id, from_status, to_status, source, detail, callback, callback_message) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [ondcOrderId, from, to, source, detail && String(detail).slice(0, 500), callback ? 'pending' : null,
        callback?.message_id ? JSON.stringify(callback) : null]
    );
    await conn.commit();
    if (to === 'cancelled' && from !== 'created' && !row.is_test) emitTenantEvent(row.tenant_id, 'order.cancelled', {
      ondc_order_id: ondcOrderId, transaction_id: row.transaction_id, status: to, previous_status: from,
      reason_code: row.cancel_reason_code, cancelled_by: row.cancelled_by, source,
    });
    return { found: true, changed: true, from, to };
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
};

module.exports = {
  buildQuote,
  buildOrderObject,
  getTenantByBppId,
  sendCallback,
  updateOrderStatus,
  findOrder,
  saveConfirmation,
  resolveOndcConfig,
  buildCallbackUrl,
  logWorkbenchOutbound,
};
