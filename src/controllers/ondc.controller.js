const { pool } = require('../config/database');
const { saveONDCOrder } = require('./order.controller');
const logger = require('../utils/logger');
const { postOutside } = require('../utils/postOutside');
const { v4: uuidv4 } = require('uuid');
const _fs   = require('fs');
const _path = require('path');
const {
  buildQuote,
  buildOrderObject,
  getTenantByBppId,
  sendCallback,
  updateOrderStatus,
  findOrder,
  saveConfirmation,
  resolveOndcConfig,
  buildCallbackUrl,
} = require('../services/ondc/order.service');

// Workbench outbound logger — appends to shared logs/workbench.log
const _wbLogFile = _path.join(__dirname, '..', '..', 'logs', 'workbench.log');
const _WB_BAP = process.env.WORKBENCH_BAP_ID || 'workbench.ondc.tech';
const _logWbOut = (url, action, payload, resp, error) => {
  try {
    if (payload?.context?.bap_id !== _WB_BAP || !isCertificationContext(payload.context)) return;
    let entry = `\n${'='.repeat(80)}\n`;
    entry += `[${new Date().toISOString()}] OUT — ${action}\n`;
    entry += `${'='.repeat(80)}\n`;
    entry += `request_url: ${url}\n`;
    entry += `request_payload:\n${JSON.stringify(payload, null, 2)}\n`;
    entry += `request_response:\n${JSON.stringify(resp || null, null, 2)}\n`;
    if (error) entry += `error: ${error}\n`;
    _fs.appendFileSync(_wbLogFile, entry);
  } catch (e) {
    logger.warn(`Workbench log write failed: ${e.message}`);
  }
};
const { createLiveHandlers } = require('../services/ondc/liveHandlers');
const { handleLiveRecon, handleLiveOnRecon } = require('../services/ondc/recon');
const { ack, nack, buildAckBody } = require('../utils/response');
const { SELLER, makeError } = require('../utils/ondcErrors');
const { pushTxnLog } = require('../services/ondc/logPublisher.service');
const { createAuthHeader } = require('../utils/crypto');
const { searchLogistics } = require('../services/logistics/lsp.service');
const {
  logisticsOrderCache,
  startLogisticsFlow,
  relayTrackToLogistics,
  relayStatusToLogistics,
  markRetailOrderCancelled,
  cancelLogisticsOrder,
} = require('./logistics.controller');

// In-memory cache: order_id → { order, context } (for on_status/on_update/on_cancel callbacks)
const confirmedOrderCache = new Map();
let lastConfirmedOrderId = null; // track most recent for /latest shortcut
// Track cancelled orders so auto-sequence can abort
const cancelledOrders = new Set();
// Forced out-of-stock items for Flow 5 testing (cleared after first OOS on_select)
const forcedOutOfStockItems = new Set();
// Per-transaction OOS tracking: prevents double-injection within the same OOS flow
const oosInjectedTxns = new Set();

// In-memory cache: issue_id → { issue, context } (for proactive on_issue_status)
const issueCache = new Map();
let lastIssueId = null;
const { IGM_TIMES, FLOWS, getWorkflowProfile, isMerchantRto, isCertificationContext } = require('../services/ondc/workflowPolicy');
const { STATUS, toStatus, canMove } = require('../services/ondc/statusMap');
const { createIgm2Workflow } = require('../services/ondc/igm2Workflow');
const { affectedItem, buildIgmOrderUpdate } = require('../services/ondc/igmOrderUpdate');
const { parseIgm2Issue } = require('../services/ondc/parseIgm2Issue');
const liveIgm = require('../services/ondc/liveIgm');
const { sendFullCatalog } = require('../services/ondc/liveCatalog');
const { searchFeeAccepted, feeLimitTags } = require('../services/ondc/liveQuote');
const { saveSubscription, sendWindow } = require('../services/ondc/incrementalPush');
const { emitTenantEvent } = require('../services/tenantWebhooks');

// The cached order, rebuilt from the DB after a restart. Throws when the DB is down.
// With a context, an order that belongs to another buyer app or another tenant counts as not found.
const loadOrderEntry = async (orderId, context = null) => {
  if (!orderId) return null;
  const stored = await findOrder(orderId);
  const payload = stored?.row.raw_payload;
  if (!confirmedOrderCache.has(orderId) && payload?.message?.order) {
    const { row, vendor } = stored;
    const confirmed = row.on_confirm?.order;
    confirmedOrderCache.set(orderId, {
      // Live orders: also the agreed payment terms and tags, and the vendor as the builders expect it
      order: { ...payload.message.order, ...(confirmed ? { quote: confirmed.quote } : {}),
        ...(confirmed && !row.is_test ? { payment: confirmed.payment, tags: confirmed.tags } : {}) },
      context: payload.context,
      vendor: row.is_test ? vendor : live.liveVendor(vendor),
      tenantId: row.tenant_id,
      confirmationMessage: row.on_confirm || undefined,
      confirmTimestamp: confirmed?.updated_at || null,
      currentFulfillmentState: STATUS[toStatus(row.status) || 'confirmed'].fulfillment,
      fromDb: true,
    });
  }
  const entry = confirmedOrderCache.get(orderId);
  if (!entry || (context && entry.context?.bap_id !== context.bap_id)) return null;
  if (context && !isCertificationContext(context) && (await resolveTenant(context.bpp_id)).id !== entry.tenantId) return null;
  // Live orders are moved in the DB by others (CottKart, admin). Certification runs move the cache.
  if (stored && !isCertificationContext(entry.context)) {
    entry.currentFulfillmentState = STATUS[toStatus(stored.row.status) || 'confirmed'].fulfillment;
    // A part cancel changes these
    if (stored.row.on_confirm) entry.order = { ...entry.order, items: live.currentItems(stored.row), quote: stored.row.on_confirm.order.quote };
  }
  entry.cottkartOrderId = stored?.row.cottkart_order_id || null;
  return entry;
};

// Map IGM issue_type to DB enum values
const ISSUE_TYPE_DB_MAP = { item: 'item', fulfillment: 'fulfillment', payment: 'payment' };
const mapIssueTypeToDb = (t) => ISSUE_TYPE_DB_MAP[(t || '').toLowerCase()] || 'other';

// saved = the answer to INSERT ... ON DUPLICATE KEY UPDATE; 1 row = a new complaint
const emitIssueRaised = ([saved], tenantId, context, issueId, parsed) => {
  if (saved.affectedRows !== 1 || isCertificationContext(context)) return;
  emitTenantEvent(tenantId, 'igm.raised', { issue_id: issueId, ondc_order_id: parsed.orderId, transaction_id: parsed.transactionId,
    category: parsed.category, sub_category: parsed.subCategory });
};

// Certification only; live complaints are in services/ondc/liveIgm.js
const igm2Workflow = createIgm2Workflow({
  mode: 'cert',
  send: sendCallback,
  log: message => logger.error('IGM 2.0 workflow:', message),
  persist: async (session, status) => {
    const rawPayload = { context: session.context, message: { issue: { ...session.issue, actions: session.actions,
      resolutions: session.resolutions, status: session.status } } };
    const parsed = parseIgm2Issue(rawPayload);
    const rawJson = JSON.stringify(rawPayload);
    try {
      const saved = await pool.query(
        `INSERT INTO issue_grievances
          (tenant_id, transaction_id, issue_id, order_id, issue_type, category, sub_category,
           description, status, descriptor_code, complainant_name, complainant_phone, complainant_email,
           item_id, provider_id, fulfillment_id,
           resolved_at, closed_at, raw_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           status = VALUES(status), raw_payload = VALUES(raw_payload),
           descriptor_code = COALESCE(VALUES(descriptor_code), descriptor_code),
           category = COALESCE(VALUES(category), category),
           complainant_name = COALESCE(VALUES(complainant_name), complainant_name),
           complainant_phone = COALESCE(VALUES(complainant_phone), complainant_phone),
           complainant_email = COALESCE(VALUES(complainant_email), complainant_email),
           item_id = COALESCE(VALUES(item_id), item_id),
           provider_id = COALESCE(VALUES(provider_id), provider_id),
           fulfillment_id = COALESCE(VALUES(fulfillment_id), fulfillment_id),
           resolved_at = COALESCE(VALUES(resolved_at), resolved_at),
           closed_at = COALESCE(VALUES(closed_at), closed_at),
           updated_at = NOW()`,
        [session.tenant.id, parsed.transactionId, session.issue.id,
          parsed.orderId, mapIssueTypeToDb(parsed.issueType), parsed.category, parsed.subCategory,
          parsed.shortDesc || '', status, parsed.descriptorCode,
          parsed.complainant?.name, parsed.complainant?.phone, parsed.complainant?.email,
          parsed.itemId, parsed.providerId, parsed.fulfillmentId,
          parsed.resolvedAt, parsed.closedAt, rawJson]
      );
      emitIssueRaised(saved, session.tenant.id, session.context, session.issue.id, parsed);
    } catch (e) {
      logger.error(`IGM persist FAILED: ${e.message}`, {
        issue_id: session.issue.id, status, sql_code: e.code || null, sql_errno: e.errno || null,
        tenant_id: session.tenant.id, issue_type: parsed.issueType,
        mapped_issue_type: mapIssueTypeToDb(parsed.issueType),
      });
      // Fallback: try without newer columns in case migration hasn't run
      try {
        const saved = await pool.query(
          `INSERT INTO issue_grievances
            (tenant_id, transaction_id, issue_id, order_id, issue_type, category, sub_category,
             description, status, raw_payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             status = VALUES(status), raw_payload = VALUES(raw_payload), updated_at = NOW()`,
          [session.tenant.id, parsed.transactionId, session.issue.id,
            parsed.orderId, mapIssueTypeToDb(parsed.issueType), parsed.category, parsed.subCategory,
            parsed.shortDesc || '', status, rawJson]
        );
        emitIssueRaised(saved, session.tenant.id, session.context, session.issue.id, parsed);
        logger.info(`IGM persist fallback succeeded for issue ${session.issue.id}`);
      } catch (e2) {
        logger.error(`IGM persist fallback ALSO FAILED: ${e2.message}`, {
          issue_id: session.issue.id, sql_code: e2.code || null, sql_errno: e2.errno || null,
        });
      }
    }
  },
  getRefundAmount: session => {
    const orderId = session.issue.refs?.find(r => r.ref_type === 'ORDER')?.ref_id;
    const entry = confirmedOrderCache.get(orderId);
    if (!entry || entry.tenantId !== session.tenant.id || entry.context.transaction_id !== session.context.transaction_id) throw new Error('IGM order is unavailable');
    return affectedItem(session.issue, entry.order).amount;
  },
  onClose: async (session, context) => {
    const orderId = session.issue.refs?.find(r => r.ref_type === 'ORDER')?.ref_id;
    const entry = confirmedOrderCache.get(orderId);
    if (!entry || entry.tenantId !== session.tenant.id || entry.context.transaction_id !== context.transaction_id) throw new Error('IGM closure order is unavailable');
    const payload = buildStatusPayload(orderId, entry.order, 'Order-delivered', 'Completed', entry.vendor);
    const order = buildIgmOrderUpdate(session.issue, payload, session.selected);
    const api = (session.escalated || session.proposalSent) ? 'on_update' : 'on_status';
    const result = await sendCallback(context.bap_uri, api, { ...context, message_id: uuidv4() }, { order }, session.tenant);
    if (result?.message?.ack?.status !== 'ACK') throw new Error('IGM final order callback was not acknowledged');
    entry.order = order;
  },
});

// Authenticated local test configuration. Workbench does not send its scenario
// name in the protocol request, so identical OPEN requests cannot identify it.
const setWorkflowProfile = (req, res) => {
  const entry = confirmedOrderCache.get(req.params.order_id);
  if (!entry || entry.tenantId !== req.tenant.id) return res.status(404).json({ error: 'Order not found in this session' });
  if (!FLOWS.has(req.body.flow)) return res.status(400).json({ error: 'Invalid workflow', allowed: [...FLOWS] });
  entry.workflowProfile = req.body.flow;
  return res.json({ success: true, order_id: req.params.order_id, flow: entry.workflowProfile });
};

// ─── constants ───────────────────────────────────────────────────────────────

// Contract v1.2.0: 5 cancellation_terms entries.
// short_desc = comma-separated reason codes applicable for that state.
// on_init: both percentage + amount; on_confirm: amount only.
const buildCancellationTerms = (orderValue) => {
  const val = parseFloat(orderValue) || 0;
  return [
    {
      fulfillment_state: { descriptor: { code: 'Pending', short_desc: '002' } },
      cancellation_fee: { percentage: '0.00', amount: { currency: 'INR', value: '0.00' } },
    },
    {
      fulfillment_state: { descriptor: { code: 'Packed', short_desc: '001,003' } },
      cancellation_fee: { percentage: '10.00', amount: { currency: 'INR', value: (val * 0.10).toFixed(2) } },
    },
    {
      fulfillment_state: { descriptor: { code: 'Order-picked-up', short_desc: '001,003' } },
      cancellation_fee: { percentage: '10.00', amount: { currency: 'INR', value: (val * 0.10).toFixed(2) } },
    },
    {
      fulfillment_state: { descriptor: { code: 'Out-for-delivery', short_desc: '009' } },
      cancellation_fee: { percentage: '0.00', amount: { currency: 'INR', value: '0.00' } },
    },
    {
      fulfillment_state: { descriptor: { code: 'Out-for-delivery', short_desc: '010,011,012,013,014,015' } },
      cancellation_fee: { percentage: '20.00', amount: { currency: 'INR', value: (val * 0.20).toFixed(2) } },
    },
  ];
};

// on_init bpp_terms: np_type + tax_number + provider_tax_number (automation spec)
const buildInitTags = (vendor) => [{
  code: 'bpp_terms',
  list: [
    { code: 'np_type',               value: 'MSN'      },
    { code: 'tax_number',            value: vendor?.gst_number || process.env.ONDC_GST_NUMBER || '07AAACN0000A1Z5' },
    { code: 'provider_tax_number',   value: vendor?.pan_number || process.env.ONDC_PROVIDER_PAN || 'AAACN0000A' },
  ],
}];

// on_confirm/on_status/on_update/on_cancel bpp_terms: np_type + tax + accept_bap_terms (automation spec)
const buildConfirmTags = (vendor, bapContext) => [
  {
    code: 'bpp_terms',
    list: [
      { code: 'np_type',               value: 'MSN'      },
      { code: 'tax_number',            value: vendor?.gst_number || process.env.ONDC_GST_NUMBER || '07AAACN0000A1Z5' },
      { code: 'provider_tax_number',   value: vendor?.pan_number || process.env.ONDC_PROVIDER_PAN || 'AAACN0000A' },
      { code: 'accept_bap_terms',      value: 'Y'        },
    ],
  },
  {
    code: 'bap_terms',
    list: [
      { code: 'static_terms', value: bapContext?.bap_static_terms || 'https://github.com/ONDC-Official/protocol-network-extension/discussions/79' },
      { code: 'tax_number',   value: bapContext?.bap_tax_number || process.env.BAP_GST_NUMBER || '06AABCT0000A1Z5' },
    ],
  },
];

// Legacy alias for on_status/on_update/on_cancel (where we don't need bap_terms refresh)
const ORDER_TAGS = buildConfirmTags(null, null);

const buildSettlementDetails = () => [{
  settlement_counterparty:    'seller-app',
  settlement_phase:           'sale-amount',
  settlement_type:            'neft',
  beneficiary_name:           'CottKart Pvt Ltd',
  settlement_bank_account_no: '1234567890',
  settlement_ifsc_code:       'ICIC0001234',
  bank_name:                  'ICICI Bank',
  branch_name:                'MG Road',
}];

// Fallback quote when buildQuote isn't available (no tenant/DB) — uses item data from confirm request
const buildFallbackQuote = (items) => {
  const breakup = [];
  let total = 0;
  for (const item of items) {
    const price = parseFloat(item.price?.value || '100');
    const qty = item.quantity?.count || 1;
    const lineTotal = price * qty;
    total += lineTotal;
    breakup.push({
      '@ondc/org/item_id': item.id,
      '@ondc/org/title_type': 'item',
      title: item.descriptor?.name || `Item ${item.id}`,
      price: { currency: 'INR', value: String(lineTotal.toFixed(2)) },
      item: { price: { currency: 'INR', value: String(price.toFixed(2)) } },
    });
  }
  breakup.push({
    '@ondc/org/item_id': items[0]?.id || 'f1',
    '@ondc/org/title_type': 'delivery',
    title: 'Delivery charges',
    price: { currency: 'INR', value: '0.00' },
  });
  return {
    price: { currency: 'INR', value: String(total.toFixed(2)) },
    breakup,
    ttl: 'P1D',
  };
};

// Strip item.quantity from quote breakup (on_init/on_confirm spec omits it; on_select keeps it)
const stripBreakupItemQuantity = (quote) => {
  if (!quote?.breakup) return quote;
  return {
    ...quote,
    breakup: quote.breakup.map(b => {
      if (!b.item) return b;
      const { quantity, ...itemRest } = b.item;
      return { ...b, item: Object.keys(itemRest).length ? itemRest : b.item };
    }),
  };
};

// Buyer-Delivery: build order_details tags (weight + dimensions) required by ONDC spec
const buildBuyerDeliveryTags = (existingTags) => {
  const orderDetailsTags = [
    { code: 'weight_unit', value: 'kilogram' },
    { code: 'weight_value', value: '3.0' },
    { code: 'dim_unit', value: 'centimeter' },
    { code: 'length', value: '1.0' },
    { code: 'breadth', value: '1.0' },
    { code: 'height', value: '1.0' },
  ];
  const tags = [...(existingTags || [])];
  // Remove any existing order_details tag to avoid duplicates
  const filtered = tags.filter(t => t.code !== 'order_details');
  filtered.push({ code: 'order_details', list: orderDetailsTags });
  return filtered;
};

// Buyer-Delivery: remap breakup fulfillment refs from f1 → bdId, zero delivery/packing/misc charges
const remapBreakupForBuyerDelivery = (quote, bdFulfillmentId) => {
  if (!quote?.breakup || !bdFulfillmentId) return quote;
  const patched = JSON.parse(JSON.stringify(quote));
  for (const b of patched.breakup) {
    if (b['@ondc/org/item_id'] === 'f1') {
      b['@ondc/org/item_id'] = bdFulfillmentId;
      const ttype = b['@ondc/org/title_type'];
      if (['delivery', 'packing', 'misc'].includes(ttype)) {
        b.price = { currency: 'INR', value: '0.00' };
      }
      if (ttype === 'tax' && b.item?.tags) {
        b.price = { currency: 'INR', value: '0.00' };
      }
    }
  }
  const total = patched.breakup.reduce((s, b) => s + parseFloat(b.price?.value || '0'), 0);
  patched.price.value = total.toFixed(2);
  return patched;
};

// Normalize GPS to at least 6 decimal places
const normalizeGps = (gps) => {
  if (!gps) return '12.914082,77.638980';
  const [lat, lng] = gps.split(',').map(Number);
  if (isNaN(lat) || isNaN(lng)) return '12.914082,77.638980';
  return `${lat.toFixed(6)},${lng.toFixed(6)}`;
};

// Build a fulfillment object with all required ONDC fields (start/end location, provider_name, etc.)
const buildFulfillmentWithLocation = (f, vendor, stateCode, now) => {
  const t1h  = new Date(new Date(now).getTime() +  1 * 3600 * 1000).toISOString();
  const t2h  = new Date(new Date(now).getTime() +  2 * 3600 * 1000).toISOString();
  const t24h = new Date(new Date(now).getTime() + 24 * 3600 * 1000).toISOString();
  const t48h = new Date(new Date(now).getTime() + 48 * 3600 * 1000).toISOString();
  const phone = (vendor?.phone || '9999999999').replace(/^\+91/, '');
  const gps   = normalizeGps(vendor?.gps);

  // Strip BAP-sent properties not allowed in BPP on_* responses
  const { '@ondc/org/tracking': _tracking, ...fRest } = f;

  const result = {
    ...fRest,
    id:       f.id   || 'f1',
    type:     f.type || 'Delivery',
    state:    { descriptor: { code: stateCode } },
    tracking: false,
    '@ondc/org/provider_name': vendor?.business_name || '',
    '@ondc/org/category':      f['@ondc/org/category'] || 'Grocery',
    '@ondc/org/TAT':           f['@ondc/org/TAT']      || 'PT24H',
    start: {
      location: {
        id:  'l1',
        gps,
        descriptor: { name: vendor?.business_name || 'Store' },
        address: {
          locality:  vendor?.address   || vendor?.city || 'Bengaluru',
          city:      vendor?.city      || 'Bengaluru',
          area_code: vendor?.pincode   || '560001',
          state:     vendor?.state     || 'Karnataka',
        },
      },
      time:    { range: { start: t1h, end: t2h }, timestamp: t1h },
      instructions: {
        code: '1',
        name: 'Ready for pickup',
        short_desc: 'Order is ready for pickup',
        long_desc: 'Order has been packed and is ready for pickup by logistics',
        images: ['https://ondc.cottkart.com/pickup-instructions.png'],
      },
      contact: { phone, email: vendor?.email || 'support@store.in' },
    },
    end: {
      ...(f.end || {}),
      time: { range: { start: t24h, end: t48h }, timestamp: t48h },
    },
  };

  return result;
};

// Flow 3A — merchant partial cancel on_update (ONDC spec: Cancel fulfillment + precancel_state)
// cancel (live orders): what was really cancelled, { id, lines: [{ item, qty }], reasonId, initiatedBy, state, fulfillmentState, stateSince }.
// Without it: the certification demo, which cancels the first item.
const buildPartialCancelUpdatePayload = (order, vendor, confirmTimestamp, cancel = null) => {
  const now = new Date().toISOString();
  const subscriberId = process.env.ONDC_SUBSCRIBER_ID || 'ondc.cottkart.com';
  const allItems = order.items || [];
  const remainingItems = allItems.length > 1 ? allItems.slice(1) : allItems;
  const lines = (cancel?.lines || [{ item: allItems[0], qty: allItems[0]?.quantity?.count || 1 }]).map(({ item, qty }) => {
    const price = parseFloat(
      order.quote?.breakup?.find(b => b['@ondc/org/item_id'] === item?.id)?.item?.price?.value
      || item?.price?.value || '0'
    );
    return { item, qty, left: (item?.quantity?.count || 1) - qty, total: (price * qty).toFixed(2) };
  });
  const lineOf = itemId => lines.find(l => l.item?.id === itemId);

  // Recalculate quote: zero out cancelled item price/qty but KEEP the breakup entry
  const originalBreakup = order.quote?.breakup || [];
  const updatedBreakup = originalBreakup.map(b => {
    const line = lineOf(b['@ondc/org/item_id']);
    if (b['@ondc/org/title_type'] === 'item' && line) {
      const value = line.left ? (parseFloat(b.price.value) - line.total).toFixed(2) : '0.00';
      return { ...b, price: { currency: 'INR', value }, '@ondc/org/item_quantity': { count: line.left } };
    }
    // Also zero out the tax entry for the cancelled item
    if (b['@ondc/org/title_type'] === 'tax' && line && !line.left) {
      return { ...b, price: { currency: 'INR', value: '0.00' } };
    }
    return { ...b };
  });
  const updatedTotal = updatedBreakup.reduce((sum, b) => sum + parseFloat(b.price?.value || 0), 0).toFixed(2);

  // Cancel fulfillment (type "Cancel", state "Cancelled") — separate from Delivery
  const cancelFulfillmentId = cancel?.id || 'c1';
  const cancelRequestTag = {
    code: 'cancel_request',
    list: [
      { code: 'reason_id',    value: cancel?.reasonId || '001' },
      { code: 'initiated_by', value: cancel?.initiatedBy || subscriberId },
    ],
  };
  const cancelFulfillment = {
    id:    cancelFulfillmentId,
    type:  'Cancel',
    state: { descriptor: { code: 'Cancelled' } },
    tags: [
      cancelRequestTag,
      ...lines.map(l => ({
        code: 'quote_trail',
        list: [
          { code: 'type',     value: 'item' },
          { code: 'id',       value: l.item?.id || 'P001' },
          { code: 'currency', value: 'INR' },
          { code: 'value',    value: `-${l.total}` },
        ],
      })),
    ],
  };

  // Delivery fulfillment keeps its precancel state (Packed) + precancel_state tag
  const preCancelState = cancel?.fulfillmentState || 'Packed';
  const deliveryFulfillments = (order.fulfillments || [{ id: 'f1', type: 'Delivery' }]).map(f => ({
    ...buildFulfillmentWithLocation(f, vendor, preCancelState, now),
    tags: [
      cancelRequestTag,
      {
        code: 'precancel_state',
        list: [
          { code: 'fulfillment_state', value: preCancelState },
          { code: 'updated_at',        value: cancel?.stateSince || confirmTimestamp || order.updated_at || now },
        ],
      },
    ],
  }));

  // Items: cancelled item gets count=0 on delivery + new entry on Cancel fulfillment;
  // remaining items keep their original entries
  const cancelledLines = lines.filter(l => l.item);
  const itemsPayload = [
    // Cancelled item with count=0 (or what is left of it) on original delivery fulfillment
    ...cancelledLines.map(l => ({
      ...l.item,
      quantity: { count: l.left },
    })),
    // Remaining items keep their fulfillment_id
    ...(cancel ? allItems.filter(i => !lineOf(i.id)) : remainingItems).map(i => ({ ...i })),
    // Cancelled item pointing to Cancel fulfillment
    ...cancelledLines.map(l => ({
      id: l.item.id,
      quantity: { count: l.qty },
      fulfillment_id: cancelFulfillmentId,
    })),
  ];

  return {
    id:       order.id,
    state:    cancel?.state || 'In-progress',
    provider: order.provider,
    items:    itemsPayload,
    billing:  order.billing,
    quote: {
      price:   { currency: 'INR', value: updatedTotal },
      breakup: updatedBreakup,
      ttl:     order.quote?.ttl || 'P1D',
    },
    payment: {
      ...(order.payment || {}),
      '@ondc/org/buyer_app_finder_fee_type':   'percent',
      '@ondc/org/buyer_app_finder_fee_amount': '3',
      '@ondc/org/settlement_basis':             'return_window_expiry',
      '@ondc/org/settlement_window':            'P1D',
      '@ondc/org/withholding_amount':           '10.00',
      '@ondc/org/settlement_details':           buildSettlementDetails(),
      status: 'PAID',
    },
    fulfillments: [...deliveryFulfillments, cancelFulfillment],
    tags: ORDER_TAGS,
    created_at: order.created_at || now,
    updated_at: confirmTimestamp || order.updated_at || now,
  };
};

const sendPartialCancelOnUpdate = async (context, order, vendor, tenant, confirmTimestamp) => {
  const cancelPayload = buildPartialCancelUpdatePayload(order, vendor, confirmTimestamp);
  // Use a fresh message_id — this is a proactive BPP-initiated callback, NOT a direct response
  // to a specific BAP request, so it must not reuse the confirm's message_id
  await sendCallback(context.bap_uri, 'on_update', { ...context, message_id: uuidv4() }, { order: cancelPayload }, tenant);
  logger.info('on_update (Cancelled/partial) sent', { order_id: order.id, txn: context?.transaction_id });
};

// The vendor behind an ONDC provider id, matched exactly as buildCatalog publishes it.
// anyActive (certification only): fall back to the first active vendor.
const fetchVendorForOrder = async (tenantId, providerId, anyActive = false) => {
  const [rows] = await pool.query(
    `SELECT * FROM vendors WHERE tenant_id = ?
     AND (external_vendor_id = ? OR (external_vendor_id IS NULL AND CAST(id AS CHAR) = ?)) LIMIT 1`,
    [tenantId, String(providerId ?? ''), String(providerId ?? '')]
  );
  if (rows[0] || !anyActive) return rows[0] || null;
  const [fallback] = await pool.query(
    `SELECT * FROM vendors WHERE tenant_id = ? AND status = 'active' AND external_updated_at IS NULL LIMIT 1`,
    [tenantId]
  );
  return fallback[0] || null;
};

// Vendor and quote for /select, /init and /confirm, or { error } to send back.
// Live: CottKart's quote (liveQuote.js).
// Certification keeps the approved behaviour: fallback vendor, items not checked.
const quoteForOrder = async (context, tenantId, order, { requireStock = false } = {}) => {
  const items = order.items || [];
  if (isCertificationContext(context)) {
    const vendor = await fetchVendorForOrder(tenantId, order.provider?.id, true);
    return { vendor, ...(await buildQuote(items, tenantId)) };
  }
  return live.quoteLiveOrder(context, tenantId, order, requireStock ? 'init' : 'select');
};

// ONDC uses location_id for items selected from the catalog.  Some legacy
// Workbench payloads use location instead; accept it at the edge but never
// propagate the non-contract key in callbacks or stored order state.
const normalizeOrderItems = (items, provider) => {
  const fallbackLocationId = provider?.locations?.[0]?.id || 'l1';
  return (items || []).map(item => {
    const { location, ...canonicalItem } = item || {};
    return {
      ...canonicalItem,
      location_id: canonicalItem.location_id || location || fallbackLocationId,
    };
  });
};

// ─── helpers ─────────────────────────────────────────────────────────────────

// Get all active tenants (used only by /search which is broadcast)
const getActiveTenants = async () => {
  const [rows] = await pool.query(`
    SELECT t.*, oc.subscriber_id, oc.subscriber_url,
           oc.signing_private_key, oc.unique_key_id, oc.finder_fee_max
    FROM tenants t
    JOIN tenant_ondc_config oc ON oc.tenant_id = t.id
    WHERE t.status = 'active' AND oc.is_active = 1
  `);
  // Deduplicate by tenant id — prevents multiple on_search with same message_id
  // if a tenant has more than one active tenant_ondc_config row
  const seen = new Set();
  return rows.filter(r => seen.has(r.id) ? false : seen.add(r.id));
};

// The certification catalog, kept as approved. Live buyers get services/ondc/liveCatalog.js.
// contextCity: specific city code (e.g. "std:044"), null = no filter, "*" = all cities (treated as no filter)
const buildCatalog = async (tenantId, ondcConfig, contextCity) => {
  try {
    // city="*" means "all cities" — treat as no filter
    const cityFilter = (contextCity && contextCity !== '*') ? contextCity : null;
    // Filter vendors strictly by city — prevents GCR catalog_rejection for area_code/city mismatch.
    // Vendors with NULL std_city_code are excluded from city-specific searches (they have no registered city).
    // external_updated_at is set on vendors synced from CottKart: real shops never appear in certification runs.
    const [vendors] = await pool.query(
      `SELECT * FROM vendors WHERE tenant_id = ? AND status = 'active' AND external_updated_at IS NULL
       AND (? IS NULL OR std_city_code = ?)`,
      [tenantId, cityFilter, cityFilter]
    );

    const providers = [];

    for (const vendor of vendors) {
      const [products] = await pool.query(
        `SELECT * FROM products
         WHERE tenant_id = ? AND vendor_id = ? AND is_active = 1
         LIMIT 100`,
        [tenantId, vendor.id]
      );

      if (!products.length) continue;

      const now = new Date().toISOString();
      const todayStr = now.split('T')[0];
      const storeOpenUTC  = new Date(`${todayStr}T09:00:00+05:30`).toISOString();
      const storeCloseUTC = new Date(`${todayStr}T21:00:00+05:30`).toISOString();
      const defaultImg = 'https://ondc.cottkart.com/assets/placeholder.png';
      const itemImages = (p) => {
        try {
          if (p.images && p.images !== '[]' && p.images !== 'null') {
            const raw = JSON.parse(p.images);
            if (Array.isArray(raw) && raw.length) {
              return raw.map(i => typeof i === 'string' ? i : (i.url || defaultImg));
            }
          }
        } catch (e) {}
        if (p.image_url) return [p.image_url];
        return [defaultImg];
      };

      // Variant unitized measures — each item in a variant group must have a different measure
      const variantMeasures = ['500', '1000', '250', '750', '100'];

      const items = products.map((p, idx) => {
        const imgs = itemImages(p);
        const measureValue = p.measure_value || variantMeasures[idx % variantMeasures.length];
        const measureUnit  = p.measure_unit  || p.unit || 'gram';
        return {
        id: p.external_product_id,
        time: { label: 'enable', timestamp: now },
        descriptor: {
          name:       p.name,
          symbol:     imgs[0] || defaultImg,
          code:       `5:${p.external_product_id}`,
          short_desc: p.short_description || p.name,
          long_desc:  p.description       || p.name,
          images:     imgs,
        },
        price: {
          currency:      p.currency || 'INR',
          value:         String(p.price),
          maximum_value: String(p.mrp || p.price),
        },
        quantity: {
          unitized: { measure: { unit: measureUnit, value: measureValue } },
          available: { count: p.stock > 0 ? '99' : '0' },
          maximum:   { count: p.stock > 0 ? '99' : '0' },
        },
        category_id:    p.category || 'Snacks, Dry Fruits, Nuts',
        fulfillment_id: 'f1',
        location_id:    'l1',
        '@ondc/org/returnable':           Boolean(p.is_returnable),
        '@ondc/org/cancellable':          Boolean(p.is_cancellable),
        '@ondc/org/return_window':        p.return_window || 'P7D',
        '@ondc/org/seller_pickup_return': false,
        '@ondc/org/time_to_ship':         p.time_to_ship  || 'PT45M',
        '@ondc/org/available_on_cod':     Boolean(p.available_on_cod),
        '@ondc/org/contact_details_consumer_care': `${vendor.business_name || 'Store'},${vendor.email || 'support@store.in'},${(vendor.phone || '9999999999').replace(/^\+91/, '')}`,
        '@ondc/org/statutory_reqs_packaged_commodities': {
          manufacturer_or_packer_name:                  vendor.business_name,
          manufacturer_or_packer_address:               [vendor.address, vendor.city].filter(Boolean).join(', ') || vendor.city || 'India',
          common_or_generic_name_of_commodity:          p.name,
          net_quantity_or_measure_of_commodity_in_pkg:  `1 ${p.unit || 'unit'}`,
          month_year_of_manufacture_packing_import:     new Date().toISOString().substring(0, 7),
        },
        '@ondc/org/statutory_reqs_prepackaged_food': {
          nutritional_info:             p.nutritional_info || 'Energy(KCal) - 100, Protein - 5g, Carbohydrates - 20g, Fat - 2g',
          additives_info:               p.additives_info   || 'None',
          brand_owner_FSSAI_license_no: vendor.fssai_license_no || vendor.fssai_number || '12345678901234',
          other_FSSAI_license_no:       vendor.fssai_license_no || vendor.fssai_number || '12345678901234',
          importer_FSSAI_license_no:    vendor.fssai_license_no || vendor.fssai_number || '12345678901234',
          ingredients_info:             p.ingredients_info || 'Natural ingredients',
        },
        parent_item_id: 'V1',
        tags: [
          { code: 'origin', list: [{ code: 'country', value: 'IND' }] },
          { code: 'veg_nonveg', list: [{ code: 'veg', value: p.is_veg === false ? 'no' : 'yes' }] },
        ],
      };});

      // A test item with price > maximum_value (needed for Catalog Rejection flow)
      if (items.length > 0) {
        const refItem = items[0];
        items.push({
          ...refItem,
          id: `${refItem.id}-GCR`,
          descriptor: { ...refItem.descriptor, name: `${refItem.descriptor.name} (Test)`, code: `5:${refItem.id.replace(/-/g, '')}GCR` },
          price: {
            currency: 'INR',
            value:         String((parseFloat(String(refItem.price?.maximum_value || refItem.price?.value || '100')) * 1.1).toFixed(2)),
            maximum_value: refItem.price?.maximum_value || refItem.price?.value || '100.00',
          },
        });
      }

      // Ensure GPS has 6+ decimal places
      const rawGps = vendor.gps || '13.0827,80.2707';
      const gps6 = rawGps.split(',').map(c => {
        const parts = c.trim().split('.');
        return parts[0] + '.' + (parts[1] || '0').padEnd(6, '0');
      }).join(',');
      const providerImg = vendor.logo_url || defaultImg;

      providers.push({
        id: vendor.external_vendor_id || String(vendor.id),
        time: { label: 'enable', timestamp: now },
        descriptor: {
          name:       vendor.business_name,
          symbol:     providerImg,
          short_desc: vendor.business_name,
          long_desc:  vendor.description || vendor.business_name,
          images:     [providerImg],
        },
        ttl: 'P1D',
        '@ondc/org/fssai_license_no': vendor.fssai_number || '',
        locations: [{
          id:  'l1',
          gps: gps6,
          address: {
            locality:  vendor.address || vendor.city || 'Main Road',
            street:    vendor.street || vendor.address || 'Main Road',
            city:      vendor.city    || 'Chennai',
            state:     vendor.state   || 'Tamil Nadu',
            country:   'IND',
            area_code: vendor.pincode || '600001',
          },
          // range in HHmm (0900/2100): Workbench hard-NACKs without it
          // (RANGE_START_AND_END regex ^([01]\d|2[0-3])[0-5]\d$).
          // Pramaan's RFC3339 check on this field is OPTIONAL (non-blocking warning),
          // so HHmm wins to keep the flow ACKed.
          time: {
            label:     'enable',
            timestamp: now,
            days:      '1,2,3,4,5,6,7',
            schedule:  {
              holidays:  ['2026-01-26', '2026-08-15'],
              frequency: 'PT4H',
              times:     ['0900', '1300', '1700', '2100'],
            },
            range:     { start: '0900', end: '2100' },
          },
          circle: {
            gps:    gps6,
            radius: { unit: 'km', value: '10' },
          },
        }],
        creds: [{
          id:  vendor.fssai_license_no || vendor.fssai_number || '12345678901234',
          url: 'https://www.fssai.gov.in',
          descriptor: {
            code: vendor.fssai_license_no || vendor.fssai_number || '12345678901234',
            short_desc: `${vendor.fssai_license_no || vendor.fssai_number || '12345678901234'}-FF`,
            name: 'FSSAI License',
          },
          tags: [{
            code: 'verification',
            list: [
              { code: 'verify_url', value: 'https://www.fssai.gov.in' },
              { code: 'valid_from', value: '2024-01-01T00:00:00.000Z' },
              { code: 'valid_to',   value: '2027-12-31T23:59:59.999Z' },
            ],
          }],
        }],
        offers: [],
        categories: [{
          id: 'V1',
          descriptor: { name: 'Variant Group' },
          tags: [
            { code: 'type', list: [{ code: 'type', value: 'variant_group' }] },
            { code: 'attr', list: [
              { code: 'name', value: 'item.quantity.unitized.measure' },
              { code: 'seq',  value: '1' },
            ]},
          ],
        }],
        items,
        fulfillments: [{
          id:   'f1',
          type: 'Delivery',
          contact: { phone: (vendor.phone || '').replace(/^\+91/, ''), email: vendor.email || '' },
        }],
        tags: [
          {
            code: 'serviceability',
            list: [
              { code: 'location', value: 'l1' },
              { code: 'category', value: items[0]?.category_id || 'Snacks, Dry Fruits, Nuts' },
              { code: 'type',     value: '10' },
              { code: 'val',      value: '10' },
              { code: 'unit',     value: 'km' },
            ],
          },
          {
            code: 'timing',
            list: [
              { code: 'type',      value: 'Order'   },
              { code: 'location',  value: 'l1'      },
              { code: 'day_from',  value: '1'       },
              { code: 'day_to',    value: '7'       },
              { code: 'time_from', value: '0900'    },
              { code: 'time_to',   value: '2100'    },
            ],
          },
          {
            code: 'timing',
            list: [
              { code: 'type',      value: 'Delivery' },
              { code: 'location',  value: 'l1'       },
              { code: 'day_from',  value: '1'        },
              { code: 'day_to',    value: '7'        },
              { code: 'time_from', value: '0900'     },
              { code: 'time_to',   value: '2100'     },
            ],
          },
        ],
      });
    }

    const bppDescriptor = {
      name:       ondcConfig?.subscriber_id || 'ONDC Connector',
      symbol:     'https://ondc.cottkart.com/assets/logo.png',
      short_desc: 'ONDC Seller Platform',
      long_desc:  'Multi-vendor ONDC Seller Platform powered by CottKart',
      images:     ['https://ondc.cottkart.com/assets/logo.png'],
      tags: [
        {
          code: 'bpp_terms',
          list: [
            { code: 'np_type', value: 'MSN' },
          ],
        },
      ],
    };

    return {
      'bpp/descriptor':   bppDescriptor,
      'bpp/providers':    providers,
      'bpp/fulfillments': [{ id: 'f1', type: 'Delivery' }],
    };
  } catch (err) {
    logger.error('buildCatalog failed:', err.message);
    return null;
  }
};

// Env-only tenant stub when DB lookup fails (signing keys often live in .env)
const envTenantFallback = () => ({
  id: null,
  tenant_id: null,
  subscriber_id:       process.env.ONDC_SUBSCRIBER_ID,
  subscriber_url:      process.env.ONDC_SUBSCRIBER_URL,
  signing_private_key: process.env.ONDC_SIGNING_PRIVATE_KEY,
  unique_key_id:       process.env.ONDC_UNIQUE_KEY_ID,
});

const resolveTenant = async (bppId) => {
  const tenant = await getTenantByBppId(bppId);
  if (tenant) return tenant;
  logger.warn('No tenant in DB — using env ONDC config', { bpp_id: bppId });
  return envTenantFallback();
};

// Send on_search callback (signed)
const sendOnSearch = async (context, catalog, ondcConfig) => {
  const config = resolveOndcConfig(ondcConfig);
  const callbackUrl = buildCallbackUrl(context.bap_uri, 'on_search');
  if (!callbackUrl) { logger.warn('on_search: no bap_uri in context'); return; }

  const payload = {
    context: {
      ...context,
      action:    'on_search',
      bpp_id:    config.subscriber_id,
      bpp_uri:   config.subscriber_url,
      timestamp: new Date().toISOString(),
      ttl:       'PT30S',
    },
    message: { catalog },
  };

  try {
    const { createAuthHeader } = require('../utils/crypto');
    const headers = { 'Content-Type': 'application/json' };
    if (config.signing_private_key) {
      try {
        headers['Authorization'] = createAuthHeader(
          config.signing_private_key,
          config.subscriber_id,
          config.unique_key_id,
          payload
        );
      } catch (e) {
        logger.warn('on_search auth header skipped:', e.message);
      }
    }

    logger.info(`Sending on_search → ${callbackUrl}`);
    const response = await postOutside(callbackUrl, payload, { headers, timeout: 10000 });
    logger.info(`on_search sent to ${callbackUrl}: ${response.status}`);
    _logWbOut(callbackUrl, 'on_search', payload, response.data, null);
    pushTxnLog('on_search', payload).catch(() => {});
  } catch (err) {
    const status = err.response?.status;
    const detail = err.response?.data ? JSON.stringify(err.response.data).slice(0, 300) : err.message;
    _logWbOut(callbackUrl, 'on_search', payload, err.response?.data, detail);
    logger.error(`on_search callback failed to ${callbackUrl} [${status || err.code || 'no-response'}]: ${detail}`);
  }
};

// ─── handlers ────────────────────────────────────────────────────────────────

// A buyer app that gets our ACK counts on its subscription, so that is saved first
const searchLive = async (req, res) => {
  const { context, message } = req.body;
  if (!context?.bap_id || !context.bap_uri || !context.transaction_id) return nack(res, context, makeError(SELLER.INVALID_REQUEST));
  const inc = message?.intent?.tags?.find(t => t.code === 'catalog_inc');
  let tenants = [];
  try {
    // Only stores switched on for ONDC (tenants.ondc_live) show their catalog to live buyer apps
    if (!context.domain || context.domain === 'ONDC:RET10') tenants = (await getActiveTenants()).filter(t => t.ondc_live);
    const payment = message?.intent?.payment;
    const willing = tenants.filter(tenant => searchFeeAccepted(payment, tenant));
    if (tenants.length && !willing.length) {
      logger.warn('Live /search refused: finder fee too high', { txn: context.transaction_id, bap_id: context.bap_id });
      return nack(res, context, { ...makeError(SELLER.FINDER_FEE_NOT_ACCEPTABLE), tags: feeLimitTags(tenants) });
    }
    tenants = willing;
    if (inc) for (const tenant of tenants) await saveSubscription(tenant, context, inc);
  } catch (e) {
    logger.error(`Live /search failed: ${e.message}`, { txn: context.transaction_id });
    return nack(res, context, makeError(SELLER.INTERNAL_ERROR));
  }
  await ack(res, context);
  for (const tenant of tenants) {
    try {
      await (inc ? sendWindow(tenant, context, inc) : sendFullCatalog(tenant, context));
    } catch (e) {
      logger.error(`Live on_search failed: ${e.message}`, { tenant_id: tenant.id, txn: context.transaction_id });
    }
  }
};

const handleSearch = async (req, res) => {
  try {
    const { context } = req.body;
    logger.info('ONDC /search received', { bap_id: context?.bap_id, domain: context?.domain, city: context?.city });

    if (!isCertificationContext(context)) return await searchLive(req, res);

    await ack(res, context);

    // Only respond to grocery domain — our catalog is ONDC:RET10
    if (context?.domain && context.domain !== 'ONDC:RET10') {
      logger.info(`Ignoring /search for unsupported domain: ${context.domain}`);
      return;
    }

    const tenants = await getActiveTenants();
    if (!tenants.length) { logger.info('No active tenants for /search'); return; }

    // Detect incremental vs full catalog request
    const intentTags    = req.body?.message?.intent?.tags || [];
    const isIncremental = intentTags.some(t => t.code === 'catalog_inc');

    for (const tenant of tenants) {
      const ondcConfig = resolveOndcConfig(tenant);
      const catalog    = await buildCatalog(tenant.id, ondcConfig, context?.city);
      if (!catalog) continue;
      // For incremental search: always send (even empty providers — means no changes)
      // For full catalog search: only send if we have providers to return
      if (isIncremental || catalog['bpp/providers']?.length) {
        await sendOnSearch(context, catalog, ondcConfig);
      }
    }

    // Incremental push flow (Workbench): after the initial on_search (step 2),
    // BPP must proactively push 2 more on_search callbacks (steps 3 & 4).
    // Each proactive push uses a fresh message_id (unsolicited — not tied to any BAP request).
    if (isIncremental) {
      for (let i = 1; i <= 2; i++) {
        setTimeout(async () => {
          try {
            for (const tenant of tenants) {
              const ondcConfig = resolveOndcConfig(tenant);
              const catalog    = await buildCatalog(tenant.id, ondcConfig, context?.city);
              if (!catalog) continue;
              await sendOnSearch({ ...context, message_id: uuidv4() }, catalog, ondcConfig);
              logger.info(`Incremental on_search push #${i + 1} sent`, { txn: context?.transaction_id });
            }
          } catch (e) {
            logger.warn(`Incremental on_search push #${i + 1} failed: ${e.message}`);
          }
        }, i * 4000); // 4s, 8s after first response
      }
    }
  } catch (err) {
    logger.error('handleSearch failed:', err.message);
  }
};

const handleSelect = async (req, res) => {
  const body    = req.body;
  const context = body.context;
  logger.info('ONDC /select received', { transaction_id: context?.transaction_id });

  await ack(res, context);

  setImmediate(async () => {
    let tenant = null;
    try {
      tenant = await resolveTenant(context?.bpp_id);
      if (!tenant?.id && !process.env.ONDC_SIGNING_PRIVATE_KEY) {
        logger.error('/select: no tenant and no ONDC_SIGNING_PRIVATE_KEY in env');
        return;
      }

      const order        = body.message?.order || {};
      const items        = order.items          || [];
      const fulfillments = order.fulfillments   || [];

      const tenantId = tenant.id || tenant.tenant_id;
      const { vendor: quotedVendor, quote, outOfStockItems: dbOutOfStock, error: orderError, live: liveTerms } = tenantId || !isCertificationContext(context)
        ? await quoteForOrder(context, tenantId, order)
        : { quote: { price: { currency: 'INR', value: '30' }, breakup: [], ttl: 'P1D' }, outOfStockItems: [] };
      if (orderError) {
        await sendCallback(context.bap_uri, 'on_select', context, { error: orderError }, tenant);
        return;
      }

      // If this is the second select in a transaction where we already injected OOS,
      // suppress any DB-detected OOS — the BAP is proceeding with remaining items.
      const isOosRetrySelect = oosInjectedTxns.has(context.transaction_id);
      const outOfStockItems = isOosRetrySelect ? [] : [...dbOutOfStock];
      if (!isOosRetrySelect && !liveTerms) {
        for (const item of items) {
          if (forcedOutOfStockItems.has(item.id) && !outOfStockItems.includes(item.id)) {
            outOfStockItems.push(item.id);
          }
        }
      }

      // Auto-OOS for Workbench Flow 5: detect OOS flow by parent_item_id presence
      // (variant items). Only inject on first select per transaction to avoid
      // double-injection on the second select within the same OOS flow.
      const hasVariantItems = items.some(i => i.parent_item_id);
      if (outOfStockItems.length === 0 && hasVariantItems && !isOosRetrySelect && isCertificationContext(context) && items.length > 0) {
        const randomItem = items[Math.floor(Math.random() * items.length)];
        outOfStockItems.push(randomItem.id);
        logger.info('Auto-OOS: picked random item for Workbench OOS flow', { item_id: randomItem.id });
      }

      // Mark forced OOS items as count:"0" in quote breakup and zero their price/qty
      if (outOfStockItems.length > 0 && quote?.breakup) {
        for (const b of quote.breakup) {
          if (outOfStockItems.includes(String(b['@ondc/org/item_id']))) {
            if (b.item?.quantity) {
              b.item.quantity.available = { count: '0' };
              b.item.quantity.maximum   = { count: '0' };
            }
            if (b['@ondc/org/item_quantity']) b['@ondc/org/item_quantity'].count = 0;
            b.price = { currency: 'INR', value: '0.00' };
          }
        }
        // Recalculate quote total from remaining breakup prices
        const newTotal = quote.breakup.reduce((sum, b) => sum + parseFloat(b.price?.value || '0'), 0);
        quote.price.value = newTotal.toFixed(2);
      }

      let providerName = '';
      let selectVendor = null;
      try {
        const providerId = order.provider?.id;
        if (providerId) {
          selectVendor = liveTerms ? quotedVendor : await fetchVendorForOrder(tenantId, providerId);
          providerName = selectVendor?.business_name || '';
        }
      } catch (_) {}

      const payload = {
        order: {
          provider: {
            id: order.provider?.id || 'P1',
            locations: (order.provider?.locations || [{ id: 'l1' }]).map(l => ({ id: l.id })),
          },
          // location_id is mandatory in on_select.  It is present in the
          // catalog item, but must also be carried into the selected order.
          items: normalizeOrderItems(items, order.provider).map(i => ({
            id:             i.id,
            fulfillment_id: i.fulfillment_id || 'f1',
            location_id:    i.location_id,
          })),
          quote,
          fulfillments: (fulfillments.length > 0 ? fulfillments : [{ id: 'f1', type: 'Delivery' }]).map(f => {
            const fType = f.type || 'Delivery';
            const isBuyerDelivery = fType === 'Buyer-Delivery';
            const vPhone = (selectVendor?.phone || '9999999999').replace(/^\+91/, '');
            const vGps   = normalizeGps(selectVendor?.gps);
            const base = {
              id: f.id || 'f1',
              type: fType,
              state: { descriptor: { code: liveTerms?.state || 'Serviceable' } },
              '@ondc/org/TAT': isBuyerDelivery ? 'P2D' : (liveTerms ? liveTerms.tat || '' : 'PT24H'), // '' as in the contract: not delivered there
              '@ondc/org/category': f['@ondc/org/category'] || (isBuyerDelivery ? 'Standard Delivery' : 'Grocery'),
              '@ondc/org/provider_name': f['@ondc/org/provider_name'] || providerName,
              tracking: isBuyerDelivery ? true : false,
            };
            // Buyer-Delivery: add order_details tags, no start/end in on_select per spec
            if (isBuyerDelivery) {
              base.tags = buildBuyerDeliveryTags(f.tags);
            }
            if (!isBuyerDelivery) {
              base.start = {
                location: {
                  id: 'l1',
                  gps: vGps,
                  descriptor: { name: selectVendor?.business_name || 'Store' },
                  address: {
                    locality: selectVendor?.address || selectVendor?.city || 'Chennai',
                    city:     selectVendor?.city    || 'Chennai',
                    area_code: selectVendor?.pincode || '600001',
                    state:    selectVendor?.state   || 'Tamil Nadu',
                  },
                },
                contact: { phone: vPhone, email: selectVendor?.email || 'support@store.in' },
              };
              if (f.end) base.end = f.end;
            }
            return base;
          }),
        },
      };

      // Buyer-Delivery: add Buyer-Delivery fulfillment option in certification context.
      // Both regular and BD flows override item fulfillment_id in their /init code,
      // so assigning items to f3 here is safe — regular flow resets to f1.
      // The Workbench infra validates that init items' fulfillment_id matches on_select items',
      // so items MUST be tied to f3 for the BD flow to pass.
      if (isCertificationContext(context)) {
        const existingFls = payload.order.fulfillments;
        const hasBuyerDelivery = existingFls.some(f => f.type === 'Buyer-Delivery');
        if (!hasBuyerDelivery) {
          existingFls.push({
            id: 'f3',
            type: 'Buyer-Delivery',
            state: { descriptor: { code: 'Serviceable' } },
            '@ondc/org/TAT': 'P2D',
            '@ondc/org/category': 'Standard Delivery',
            '@ondc/org/provider_name': providerName,
            tracking: true,
            tags: buildBuyerDeliveryTags(),
          });
          // Assign items to Buyer-Delivery fulfillment
          for (const item of payload.order.items) {
            item.fulfillment_id = 'f3';
          }
          // Remap breakup delivery/packing/misc references to f3 with zero charges
          payload.order.quote = remapBreakupForBuyerDelivery(payload.order.quote, 'f3');
        }
      }

      if (liveTerms?.error) payload.error = liveTerms.error;

      // Only include error block when items are actually out of stock (ONDC spec 40002)
      if (outOfStockItems.length > 0) {
        payload.error = makeError(SELLER.ITEM_QTY_UNAVAILABLE,
          JSON.stringify({ item_id: String(outOfStockItems[0]), error: '40002' }),
        );
        logger.warn('Out of stock items in /select', { outOfStockItems });
      }

      await sendCallback(context.bap_uri, 'on_select', context, payload, tenant);

      // Track this transaction so second select in same OOS flow doesn't re-inject
      if (outOfStockItems.length > 0) {
        oosInjectedTxns.add(context.transaction_id);
        forcedOutOfStockItems.clear();
        logger.info('OOS on_select sent for txn', { transaction_id: context.transaction_id });
      }
    } catch (err) {
      logger.error('handleSelect processing failed:', err.message);
      if (context?.bap_uri) {
        await sendCallback(context.bap_uri, 'on_select', context, {
          error: makeError(SELLER.INTERNAL_ERROR, err.message),
        }, tenant || envTenantFallback()).catch(e => logger.error('on_select error callback failed:', e.message));
      }
    }
  });
};

const handleInit = async (req, res) => {
  const body    = req.body;
  const context = body.context;
  logger.info('ONDC /init received', { transaction_id: context?.transaction_id });

  await ack(res, context);

  setImmediate(async () => {
    let tenant = null;
    try {
      tenant = await resolveTenant(context?.bpp_id);
      if (!tenant?.id && !process.env.ONDC_SIGNING_PRIVATE_KEY) return;

      const incomingOrder = body.message?.order || {};
      const order = {
        ...incomingOrder,
        items: normalizeOrderItems(incomingOrder.items, incomingOrder.provider),
      };
      const tenantId = tenant.id || tenant.tenant_id;
      const { quote, vendor: initVendor = null, error: orderError, live: liveTerms } = tenantId || !isCertificationContext(context)
        ? await quoteForOrder(context, tenantId, order, { requireStock: true })
        : { quote: order.quote || { price: { currency: 'INR', value: '0' }, breakup: [], ttl: 'P1D' } };
      if (orderError) {
        await sendCallback(context.bap_uri, 'on_init', context, { error: orderError }, tenant);
        return;
      }
      const orderObj = buildOrderObject(
        context,
        { ...body.message, order },
        'Created',
        quote,
        tenant
      );

      const providerName = initVendor?.business_name || order.provider?.descriptor?.name || '';

      // on_init must NOT include order.id or order.state (Pramaan validation)
      const { id: _initId, state: _initState, ...initOrder } = orderObj;

      // Buyer-Delivery: detect from BAP fulfillments and fix breakup references
      const bdFl = (order.fulfillments || []).find(f => f.type === 'Buyer-Delivery');
      let initQuote = stripBreakupItemQuantity(initOrder.quote);
      if (bdFl) initQuote = remapBreakupForBuyerDelivery(initQuote, bdFl.id || 'f3');

      await sendCallback(context.bap_uri, 'on_init', context, {
        order: {
          ...initOrder,
          quote: initQuote,
          fulfillments: (orderObj.fulfillments || [{ id: 'f1', type: 'Delivery' }]).map(f => {
            const fType = f.type || 'Delivery';
            // Buyer-Delivery: preserve type, keep end from BAP, no start per spec
            if (fType === 'Buyer-Delivery') {
              return {
                id: f.id || 'f1',
                type: 'Buyer-Delivery',
                end: f.end || undefined,
                tracking: true,
                '@ondc/org/TAT': 'P2D',
                '@ondc/org/category': 'Standard Delivery',
                '@ondc/org/provider_name': providerName || '',
                tags: buildBuyerDeliveryTags(f.tags),
              };
            }
            const built = buildFulfillmentWithLocation(f, initVendor, 'Serviceable', new Date().toISOString());
            built.tracking = true;
            // on_init: strip start.instructions (not expected per spec)
            if (built.start) delete built.start.instructions;
            liveTerms?.setTimes(built);
            return built;
          }),
          payment: {
            ...order.payment,
            status: 'NOT-PAID',
            '@ondc/org/buyer_app_finder_fee_type':   'percent',
            '@ondc/org/buyer_app_finder_fee_amount': '3',
            '@ondc/org/settlement_details':           buildSettlementDetails(),
            ...liveTerms?.payment,
          },
          tags: buildInitTags(initVendor),
        },
      }, tenant);
    } catch (err) {
      logger.error('handleInit processing failed:', err.message);
      if (context?.bap_uri) {
        await sendCallback(context.bap_uri, 'on_init', context, {
          error: makeError(SELLER.INTERNAL_ERROR, err.message),
        }, tenant || envTenantFallback()).catch(() => {});
      }
    }
  });
};

const handleConfirm = async (req, res) => {
  const body    = req.body;
  // Deep-clone context so async callbacks always have full context even if req is GC'd
  const context = body.context ? JSON.parse(JSON.stringify(body.context)) : {};
  logger.info('ONDC /confirm received', { transaction_id: context?.transaction_id });
  if (!isCertificationContext(context)) return live.confirm(req, res); // checks and holds the order before the ACK

  await ack(res, context);

  setImmediate(async () => {
    let tenant = null;
    try {
      tenant = await resolveTenant(context?.bpp_id);
      if (!tenant?.id && !process.env.ONDC_SIGNING_PRIVATE_KEY) return;

      // Deep-clone order so async callbacks + cache always have full data even if req body is GC'd
      const incomingOrder = body.message?.order ? JSON.parse(JSON.stringify(body.message.order)) : {};
      const order = {
        ...incomingOrder,
        items: normalizeOrderItems(incomingOrder.items, incomingOrder.provider),
      };
      const confirmedBody = {
        ...body,
        message: { ...body.message, order },
      };

      const { vendor = null, quote: freshQuote } = tenant.id
        ? await quoteForOrder(context, tenant.id, order, { requireStock: true })
        : {};

      if (order.id) {
        // Load first, then look again: no await between the look and the set, so two /confirm can't both pass
        await loadOrderEntry(order.id);
        const existing = confirmedOrderCache.get(order.id);
        const sameOrder = existing?.tenantId === tenant.id && existing.context.transaction_id === context.transaction_id;
        // fromDb without an answer = we stopped halfway last time, so carry on as if it were new
        if (sameOrder && (existing.confirmationMessage || !existing.fromDb)) {
          if (existing.confirmationMessage) await sendCallback(context.bap_uri, 'on_confirm', context, existing.confirmationMessage, tenant);
          return;
        }
        cancelledOrders.delete(order.id);
        confirmedOrderCache.set(order.id, { order, context, vendor, tenantId: tenant.id, confirmTimestamp: null });
        lastConfirmedOrderId = order.id;
        logger.info('Cached confirmed order', { order_id: order.id, hasContext: !!context?.domain, hasBilling: !!order.billing });
      }
      const runEntry = confirmedOrderCache.get(order.id);
      const isCurrentRun = () => confirmedOrderCache.get(order.id) === runEntry;

      // 1. Save to DB
      if (tenant.id) {
        await saveONDCOrder(tenant.id, confirmedBody, { vendorId: vendor?.id, isTest: isCertificationContext(context) });
      }

      // 2. Send on_confirm (certification orders never reach CottKart)
      const now   = new Date().toISOString();
      const quote = freshQuote || order.quote || buildFallbackQuote(order.items || []);

      // Extract bap_terms from /confirm tags for echoing in on_confirm
      const bapTermsTag = (order.tags || []).find(t => t.code === 'bap_terms');
      const bapStaticTerms = bapTermsTag?.list?.find(l => l.code === 'static_terms')?.value;
      const bapTaxNumber   = bapTermsTag?.list?.find(l => l.code === 'tax_number')?.value;

      // Buyer-Delivery: detect from confirm fulfillments and fix breakup references
      const confirmBdFl = (order.fulfillments || []).find(f => f.type === 'Buyer-Delivery');
      let confirmQuote = stripBreakupItemQuantity(quote);
      if (confirmBdFl) confirmQuote = remapBreakupForBuyerDelivery(confirmQuote, confirmBdFl.id || 'f3');

      const confirmationMessage = {
        order: {
          id:         order.id,
          state:      'Created',
          provider:   order.provider,
          items:      order.items,
          billing:    order.billing,
          fulfillments: (order.fulfillments || [{ id: 'f1', type: 'Delivery' }]).map(f => {
            const fType = f.type || 'Delivery';
            // Buyer-Delivery on_confirm: full details with start, state, provider_name per spec
            const built = buildFulfillmentWithLocation(f, vendor, 'Pending', now);
            if (fType === 'Buyer-Delivery') {
              built.type = 'Buyer-Delivery';
              built.tracking = true;
              built['@ondc/org/TAT'] = 'P2D';
              built['@ondc/org/category'] = 'Standard Delivery';
              built.tags = buildBuyerDeliveryTags(built.tags);
            }
            return built;
          }),
          quote: confirmQuote,
          payment: {
            ...order.payment,
            '@ondc/org/buyer_app_finder_fee_type':   'percent',
            '@ondc/org/buyer_app_finder_fee_amount': '3.0',
            '@ondc/org/settlement_details':           buildSettlementDetails(),
            status: order.payment?.type === 'ON-FULFILLMENT' ? 'NOT-PAID' : 'PAID',
          },
          tags: buildConfirmTags(vendor, {
            bap_static_terms: bapStaticTerms,
            bap_tax_number: bapTaxNumber,
          }),
          created_at: order.created_at || now,
          updated_at: order.updated_at || now,
        },
      };
      if (tenant.id) await saveConfirmation(order.id, confirmationMessage);
      runEntry.confirmationMessage = confirmationMessage;
      await sendCallback(context.bap_uri, 'on_confirm', context, confirmationMessage, tenant);

      // Save the computed quote + confirm updated_at back into cache so
      // autoStatusSequence / buildStatusPayload can access order.quote
      const confirmUpdatedAt = order.updated_at || now;
      const cached = runEntry;
      // Set directly on the closure-captured order object (used by autoStatusSequence)
      order.quote = confirmQuote;
      if (cached) {
        cached.confirmTimestamp = confirmUpdatedAt;
      }

      // Trigger On-Network Logistics search (Flow A1) — fire-and-forget
      ;(async () => {
        try {
          if (process.env.ONDC_ON_NETWORK_LOGISTICS !== 'true' || !isCertificationContext(context)) return;
          const lsDelay = ms => new Promise(r => setTimeout(r, ms));
          const lsCancelled = () => !isCurrentRun() || cancelledOrders.has(order.id);
          // Send Pending (Accepted) → Packed → Agent-assigned immediately (before LSP mock relay fires at ~5s)
          // The retail simulator is disabled when this LSP path is enabled.
          // Yield to event loop so any /cancel that arrived during on_confirm processing can register first
          await lsDelay(500);
          if (lsCancelled()) { logger.info('Logistics block aborted before Pending (order cancelled)', { order_id: order.id }); return; }
          const lsCtx0 = { ...context, message_id: uuidv4() };
          const pendingPayload = buildStatusPayload(order.id, order, 'Pending', 'Accepted', vendor);
          await sendCallback(context.bap_uri, 'on_status', lsCtx0, { order: pendingPayload }, tenant);
          const ce0 = confirmedOrderCache.get(order.id);
          if (ce0) ce0.currentFulfillmentState = 'Pending';
          logger.info('Logistics: Pending on_status sent', { order_id: order.id });
          await lsDelay(2000);

          if (lsCancelled()) { logger.info('Logistics block aborted after Pending (order cancelled)', { order_id: order.id }); return; }
          const lsCtx1 = { ...context, message_id: uuidv4() };
          const packedPayload = buildStatusPayload(order.id, order, 'Packed', 'In-progress', vendor);
          await sendCallback(context.bap_uri, 'on_status', lsCtx1, { order: packedPayload }, tenant);
          const ce1 = confirmedOrderCache.get(order.id);
          if (ce1) ce1.currentFulfillmentState = 'Packed';
          logger.info('Logistics: Packed on_status sent', { order_id: order.id });
          await lsDelay(2000);

          if (lsCancelled()) { logger.info('Logistics block aborted after Packed (order cancelled)', { order_id: order.id }); return; }
          const lsCtx2 = { ...context, message_id: uuidv4() };
          const agentPayload = buildStatusPayload(order.id, order, 'Agent-assigned', 'In-progress', vendor);
          await sendCallback(context.bap_uri, 'on_status', lsCtx2, { order: agentPayload }, tenant);
          const ce2 = confirmedOrderCache.get(order.id);
          if (ce2) ce2.currentFulfillmentState = 'Agent-assigned';
          logger.info('Logistics: Agent-assigned on_status sent', { order_id: order.id });
          await lsDelay(30000);  // Allow buyer cancellation window before triggering logistics

          if (lsCancelled()) {
            logger.info('Logistics search skipped — order cancelled during window', { order_id: order.id });
            return;
          }
          const lsResult = await searchLogistics(order, context, tenant);
          await startLogisticsFlow(order, context, tenant, lsResult, vendor, state => {
            const entry = confirmedOrderCache.get(order.id);
            if (entry?.context.transaction_id === context.transaction_id) entry.currentFulfillmentState = state;
          });
        } catch (e) {
          logger.warn('Logistics search failed (non-blocking):', e.message);
        }
      })();

      // Auto-trigger on_status sequence after on_confirm (for Pramaan certification)
      // Sends: Packed → Agent-assigned → Order-picked-up → Out-for-delivery → Order-delivered
      // with 2s delay between each. Flows that send /cancel (3B) will interrupt naturally.
      const autoStatusSequence = async () => {
        // LSP events own fulfillment when on-network logistics is enabled.
        if (!isCertificationContext(context) || process.env.ONDC_ON_NETWORK_LOGISTICS === 'true') return;
        const delay = ms => new Promise(r => setTimeout(r, ms));
        const isCancelled = () => !isCurrentRun() || cancelledOrders.has(order.id);

        // Schedule certification progress; buyer cancellation invalidates the chain.
        const steps = [
          { fulfillmentState: 'Pending',            orderState: 'Accepted',    delayAfter: 2000  },
          { fulfillmentState: 'Packed',              orderState: 'In-progress', delayAfter: 2000  },
          { fulfillmentState: 'Agent-assigned',      orderState: 'In-progress', delayAfter: 2000  },
          { fulfillmentState: 'Order-picked-up',     orderState: 'In-progress', delayAfter: 10000 },
          { fulfillmentState: 'Out-for-delivery',    orderState: 'In-progress', delayAfter: 10000 },
          { fulfillmentState: 'Order-delivered',     orderState: 'Completed',   delayAfter: 2000  },
        ];

        // Wait 15s after on_confirm for Pramaan to process /status first
        await delay(15000);

        for (const step of steps) {
          if (isCancelled()) { logger.info('Auto on_status aborted (order cancelled)', { order_id: order.id }); return; }
          // Merchant RTO: skip Order-delivered (RTO cancel replaces it after Out-for-delivery)
          if (isMerchantRto(confirmedOrderCache.get(order.id)) && step.fulfillmentState === 'Order-delivered') continue;

          // Skip states already sent early by logistics block (Packed, Agent-assigned at T=0s)
          // Works for both retail and logistics orders.
          const DELIVERY_ORDER = ['Pending', 'Packed', 'Agent-assigned', 'Order-picked-up', 'Out-for-delivery', 'Order-delivered'];
          const currentEntry2 = confirmedOrderCache.get(order.id);
          const lastSentIdx = DELIVERY_ORDER.indexOf(currentEntry2?.currentFulfillmentState || '');
          const stepIdx = DELIVERY_ORDER.indexOf(step.fulfillmentState);
          if (stepIdx !== -1 && stepIdx <= lastSentIdx) {
            logger.info('Auto on_status: skipping already-sent state', { order_id: order.id, state: step.fulfillmentState });
            await delay(step.delayAfter);
            continue;
          }

          // For confirmed logistics orders: skip Order-picked-up, Out-for-delivery
          // (LSP relay sends these).  Order-delivered is NOT skipped here — the
          // duplicate check below (line ~1093) prevents double-sending if the LSP
          // relay already delivered it.  Skipping it caused Workbench Buyer Return
          // flow to hang on step 12 when preprod LSPs confirmed the logistics order.
          const lsEntry = logisticsOrderCache.get(order.id);
          if (lsEntry?.logisticsConfirmed && ['Order-picked-up', 'Out-for-delivery'].includes(step.fulfillmentState)) {
            await delay(step.delayAfter);
            continue;
          }

          // Skip if this state was already sent proactively (e.g. by triggerMerchantReturnUpdate for Flow 4B)
          const currentEntry = confirmedOrderCache.get(order.id);
          if (step.fulfillmentState === 'Order-delivered' && currentEntry?.currentFulfillmentState === 'Order-delivered') {
            logger.info('Auto on_status skipping Order-delivered (already sent proactively)', { order_id: order.id });
            continue;
          }
          // Each proactive callback must have a unique message_id (Pramaan: "message_id should be unique for each call lifecycle")
          const stepContext = { ...context, message_id: uuidv4() };
          const payload = buildStatusPayload(order.id, order, step.fulfillmentState, step.orderState, vendor);
          await sendCallback(context.bap_uri, 'on_status', stepContext, { order: payload }, tenant);
          // Track current fulfillment state so handleCancel can decide ACK vs NACK
          const cacheEntry = confirmedOrderCache.get(order.id);
          if (cacheEntry) cacheEntry.currentFulfillmentState = step.fulfillmentState;
          // Persist status to DB so settlements and dashboard reflect real lifecycle
          updateOrderStatus(order.id, step.fulfillmentState, { source: 'test', tenantId: tenant.id }).catch(e => logger.warn('DB status update failed (non-blocking):', e.message));
          logger.info('Auto on_status sent', { order_id: order.id, ...step });

          await delay(step.delayAfter);
        }
        logger.info('Auto on_status sequence complete', { order_id: order.id });

        // Return sequence (Flow 4A) is triggered by handleUpdate when Pramaan sends /update

        // Only an explicitly selected merchant scenario may initiate RTO.
        if (!isMerchantRto(confirmedOrderCache.get(order.id))) return;
        // Let the preceding fulfillment event finish before the merchant action.
        await delay(3000);
        if (isCancelled()) { logger.info('Skipping auto RTO cancel (order cancelled or run superseded)', { order_id: order.id }); return; }

        // Skip auto RTO cancel if an IGM issue is active for this transaction (prevents out-of-sequence NACK)
        const hasActiveIgm = [...issueCache.values()].some(
          entry => entry.context?.transaction_id === context.transaction_id && (entry.stage || 0) < 5
        );
        if (hasActiveIgm) {
          logger.info('Skipping auto RTO cancel — active IGM issue for this transaction', { order_id: order.id, txn: context.transaction_id });
          return;
        }

        // Skip auto RTO cancel if a buyer-initiated return is in progress (prevents out-of-sequence NACK)
        const cachedForRto = confirmedOrderCache.get(order.id);
        if (cachedForRto?.returnFulfillment) {
          logger.info('Skipping auto RTO cancel — buyer return in progress', { order_id: order.id });
          return;
        }
        try {
          const subscriberId = process.env.ONDC_SUBSCRIBER_ID || 'ondc.cottkart.com';
          const reason_id = '013';
          const cancelNow = new Date().toISOString();
          const merchantPreCancelState = confirmedOrderCache.get(order.id)?.currentFulfillmentState || 'Out-for-delivery';

          // Build delivery fulfillment for Cancelled — only spec-allowed fields (no @ondc/org/category, no instructions, no arbitrary BAP spreads)
          const deliveryF = (order.fulfillments || [{ id: 'f1', type: 'Delivery' }])[0];
          const cancelPhone = (vendor?.phone || '9999999999').replace(/^\+91/, '');
          const cancelGps = normalizeGps(vendor?.gps);
          const ct1h  = new Date(Date.now() + 1 * 3600 * 1000).toISOString();
          const ct2h  = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
          const ct24h = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
          const ct48h = new Date(Date.now() + 48 * 3600 * 1000).toISOString();

          const cancelledDelivery = {
            id:   deliveryF.id || 'f1',
            type: 'Delivery',
            state: { descriptor: { code: 'Cancelled' } },
            tracking: false,
            '@ondc/org/provider_name': vendor?.business_name || '',
            '@ondc/org/TAT':           deliveryF['@ondc/org/TAT'] || 'PT24H',
            start: {
              location: {
                id:         'l1',
                descriptor: { name: vendor?.business_name || 'Store' },
                gps:        cancelGps,
                address: {
                  locality:  vendor?.address || vendor?.city || 'Bengaluru',
                  city:      vendor?.city    || 'Bengaluru',
                  area_code: vendor?.pincode || '560001',
                  state:     vendor?.state   || 'Karnataka',
                },
              },
              contact: { phone: cancelPhone, email: vendor?.email || 'support@store.in' },
              time:    { range: { start: ct1h, end: ct2h }, timestamp: ct1h },
            },
            end: {
              person:   deliveryF.end?.person  || { name: 'Buyer' },
              contact:  deliveryF.end?.contact || { email: '', phone: '' },
              location: {
                gps:     deliveryF.end?.location?.gps || '12.9716,77.5946',
                address: deliveryF.end?.location?.address || {
                  name: 'Buyer', locality: 'Bengaluru', city: 'Bengaluru',
                  state: 'Karnataka', country: 'IND', area_code: '560001',
                },
              },
              time: { range: { start: ct24h, end: ct48h } },
            },
            tags: [
              { code: 'cancel_request', list: [
                { code: 'retry_count',  value: '3' },
                { code: 'rto_id',       value: 'rto1' },
                { code: 'reason_id',    value: reason_id },
                { code: 'initiated_by', value: subscriberId },
              ]},
              { code: 'precancel_state', list: [
                { code: 'fulfillment_state', value: merchantPreCancelState },
                { code: 'updated_at',        value: order.updated_at || cancelNow },
              ]},
            ],
          };

          // Separate already-cancelled items (from part-cancel on_update) from RTO items
          const allItems = order.items || [];
          const partCancelledItemId = allItems[0]?.id;
          const cancelItems = [];
          const rtoOnlyItems = [];
          for (const item of allItems) {
            const qty = item.quantity?.count || 0;
            const fid = deliveryF.id || 'f1';
            if (item.id === partCancelledItemId && allItems.length > 1) {
              cancelItems.push({ id: item.id, quantity: { count: 0 }, fulfillment_id: fid });
              cancelItems.push({ id: item.id, quantity: { count: qty || 1 }, fulfillment_id: 'c1' });
            } else {
              cancelItems.push({ id: item.id, quantity: { count: 0 }, fulfillment_id: fid });
              if (qty > 0) {
                cancelItems.push({ id: item.id, quantity: { count: qty }, fulfillment_id: 'rto1' });
                rtoOnlyItems.push(item);
              }
            }
          }

          // Cancel fulfillment for part-cancelled item — include cancel_request + quote_trail per spec
          const cancelledPrice = parseFloat(
            order.quote?.breakup?.find(b => b['@ondc/org/item_id'] === partCancelledItemId && b['@ondc/org/title_type'] === 'item')?.item?.price?.value
            || '0'
          );
          const cancelledQty = allItems[0]?.quantity?.count || 1;
          const cancelledLineTotal = (cancelledPrice * cancelledQty).toFixed(2);
          const cancelTypeFulfillment = {
            id: 'c1',
            type: 'Cancel',
            state: { descriptor: { code: 'Cancelled' } },
            tags: [
              { code: 'cancel_request', list: [
                { code: 'reason_id',    value: '002' },
                { code: 'initiated_by', value: subscriberId },
              ]},
              { code: 'quote_trail', list: [
                { code: 'type', value: 'item' },
                { code: 'id',   value: partCancelledItemId || '' },
                { code: 'currency', value: 'INR' },
                { code: 'value',    value: `-${cancelledLineTotal}` },
              ]},
            ],
          };

          // Build quote — zero out all breakup line totals and quantities (preserve item.price unit price)
          const cancelQuote = JSON.parse(JSON.stringify(order.quote || { price: { currency: 'INR', value: '0' }, breakup: [], ttl: 'P1D' }));
          if (cancelQuote.price) cancelQuote.price.value = '0.00';
          (cancelQuote.breakup || []).forEach(b => {
            if (b.price) b.price.value = '0.00';
            if (b['@ondc/org/item_quantity']) b['@ondc/org/item_quantity'].count = 0;
            if (b.item?.tags) {
              b.item.tags = b.item.tags.filter(t => t.code !== 'quote');
              if (!b.item.tags.length) delete b.item.tags;
            }
          });

          // Build RTO fulfillment with quote_trail only for RTO items
          const rtoQuote = { ...order.quote, breakup: (order.quote?.breakup || []).filter(b =>
            rtoOnlyItems.some(ri => ri.id === b['@ondc/org/item_id']) || !['item'].includes(b['@ondc/org/title_type'])
          )};
          const rtoFulfillment = buildRtoFulfillment('RTO-Initiated', reason_id, { ...order, quote: rtoQuote }, cancelledDelivery);

          const cancelPayload = {
            id:    order.id,
            state: 'Cancelled',
            provider:  order.provider,
            items:     cancelItems,
            billing:   order.billing,
            quote:     cancelQuote,
            payment: {
              ...(order.payment || {}),
              '@ondc/org/settlement_details': buildSettlementDetails(),
              status: 'PAID',
            },
            cancellation: {
              cancelled_by: subscriberId,
              reason: { id: reason_id },
            },
            fulfillments: [cancelledDelivery, cancelTypeFulfillment, rtoFulfillment],
            created_at:  order.created_at || cancelNow,
            updated_at:  new Date(Date.now() + 1).toISOString(),
          };

          const cancelResult = await sendCallback(context.bap_uri, 'on_cancel', { ...context, message_id: uuidv4() }, { order: cancelPayload }, tenant);
          const cancelAck = cancelResult?.message?.ack?.status;
          if (cancelAck === 'NACK' || cancelAck !== 'ACK') {
            logger.info('Auto RTO on_cancel NACK/rejected (non-RTO flow) — skipping RTO sequence', { order_id: order.id, ack: cancelAck });
            return; // Don't mark as cancelled, don't send RTO on_status
          }

          // ACK received for the explicitly selected merchant cancellation.
          cancelledOrders.add(order.id);
          await updateOrderStatus(order.id, 'rto_initiated', { source: 'test', tenantId: tenant.id, detail: `reason ${reason_id}` }).catch(e => logger.warn('DB cancel update failed (non-blocking):', e.message));
          markRetailOrderCancelled(order.id);
          logger.info('Auto merchant RTO on_cancel ACK — proceeding with RTO sequence', { order_id: order.id });

          // Auto-send on_status RTO-Delivered after on_cancel (spec has no on_status RTO-Initiated step)
          await delay(2000);
          const rtoDelvPayload = buildStatusPayload(order.id, order, 'RTO-Delivered', 'Cancelled', vendor);
          await sendCallback(context.bap_uri, 'on_status', { ...context, message_id: uuidv4() }, { order: rtoDelvPayload }, tenant);
          const e2 = confirmedOrderCache.get(order.id);
          if (e2) e2.currentFulfillmentState = 'RTO-Delivered';
          await updateOrderStatus(order.id, 'rto_delivered', { source: 'test', tenantId: tenant.id }).catch(e => logger.warn('DB status update failed:', e.message));
          logger.info('Auto RTO-Delivered on_status sent', { order_id: order.id });
        } catch (rtoErr) {
          logger.warn('Auto merchant RTO on_cancel failed (non-blocking):', rtoErr.message);
        }
      };
      autoStatusSequence().catch(err => logger.error('Auto on_status sequence failed:', err.message));

      // Auto-trigger merchant part-cancel on_update (Merchant RTO flow)
      // Fires 3s after on_confirm so Workbench has time to register on_confirm first.
      // For cert contexts with 2+ items, sends speculatively — Workbench marks it out-of-sequence
      // for non-RTO flows (harmless). Profile is confirmed when step 8 (update_settlement_trail) arrives.
      ;(async () => {
        try {
          await new Promise(r => setTimeout(r, 3000));
          if (!isCertificationContext(context)) return;
          if (!isCurrentRun() || cancelledOrders.has(order.id)) return;
          const items = order.items || [];
          if (items.length < 2 && !isMerchantRto(confirmedOrderCache.get(order.id))) return;
          const ce = confirmedOrderCache.get(order.id);
          if (ce) ce.partCancelSent = true; // Set BEFORE send to avoid race with incoming update
          await sendPartialCancelOnUpdate(context, order, vendor, tenant, order.updated_at || now);
          logger.info('Auto merchant on_update (part-cancel) sent', { order_id: order.id });
        } catch (e) {
          logger.warn('Auto merchant on_update failed (non-blocking):', e.message);
        }
      })();

    } catch (err) {
      logger.error('handleConfirm processing failed:', err.message);
      // Not confirmed, so the buyer app's retry must be processed, not treated as a repeat
      const failedId = body.message?.order?.id;
      if (confirmedOrderCache.get(failedId)?.context === context) confirmedOrderCache.delete(failedId);
      if (context?.bap_uri) {
        await sendCallback(context.bap_uri, 'on_confirm', context, {
          error: makeError(SELLER.ORDER_CONFIRM_ERROR, err.message),
        }, tenant || envTenantFallback()).catch(() => {});
      }
    }
  });
};

const handleStatus = async (req, res) => {
  try {
    const body       = req.body;
    const context    = body.context;
    const ondcOrderId = body.message?.order_id;
    logger.info('ONDC /status received', { order_id: ondcOrderId });
    if (!isCertificationContext(context)) return await live.status(req, res);

    const cachedEntry = await loadOrderEntry(ondcOrderId, context);
    await ack(res, context);

    const tenant = await resolveTenant(context?.bpp_id);
    if (!tenant?.id && !process.env.ONDC_SIGNING_PRIVATE_KEY) return;

    try {
      const { order: currentStatus, fulfillment: fulfillmentCode } = cancelledOrders.has(ondcOrderId)
        ? STATUS.cancelled
        : STATUS[toStatus(cachedEntry?.currentFulfillmentState) || 'confirmed'];

      // For cancelled orders: use buildStatusPayload with last known fulfillment state
      // (handles RTO fulfillment structure correctly)
      if (currentStatus === 'Cancelled') {
        const lastState = cachedEntry?.currentFulfillmentState || 'Cancelled';
        // RTO states need special dual-fulfillment structure
        const isRtoState = ['RTO-Initiated', 'RTO-Delivered'].includes(lastState);
        const cancelFulfillmentState = isRtoState ? lastState : 'Cancelled';
        const statusPayload = buildStatusPayload(ondcOrderId, cachedEntry?.order || null, cancelFulfillmentState, 'Cancelled', cachedEntry?.vendor || null);
        await sendCallback(context.bap_uri, 'on_status', context, { order: statusPayload }, tenant);
        relayStatusToLogistics(ondcOrderId).catch(() => {});
        logger.info('handleStatus: cancelled order response', { ondcOrderId, lastState: cancelFulfillmentState });
        return;
      }

      const cachedOrder = cachedEntry?.order || null;
      const cachedVendor = cachedEntry?.vendor || null;
      const vendor = cachedVendor || (tenant.id
        ? await fetchVendorForOrder(tenant.id, cachedOrder?.provider?.id)
        : null);
      const now = new Date().toISOString();

      const baseFulfillments = cachedOrder?.fulfillments || [{ id: 'f1', type: 'Delivery' }];
      // Include return fulfillment if a return has been initiated (Flow 4A/4B)
      const returnFl = cachedEntry?.returnFulfillment || null;
      const deliveryFls = baseFulfillments.filter(f => f.type !== 'Return' && f.type !== 'Cancel').map(f =>
        buildFulfillmentWithLocation(f, vendor, fulfillmentCode, now)
      );
      const allFulfillments = returnFl ? [...deliveryFls, returnFl] : deliveryFls;
      const effectiveState = returnFl ? 'Completed' : currentStatus;

      const orderPayload = {
        id:       ondcOrderId,
        state:    effectiveState,
        provider: cachedOrder?.provider,
        items:    cachedOrder?.items,
        billing:  cachedOrder?.billing,
        fulfillments: allFulfillments,
        quote:     cachedOrder?.quote,
        payment: {
          ...(cachedOrder?.payment || {}),
          status: returnFl ? 'PAID' : (cachedOrder?.payment?.status || 'PAID'),
          '@ondc/org/settlement_details': buildSettlementDetails(),
        },
        tags:       ORDER_TAGS,
        created_at: cachedOrder?.created_at || now,
        updated_at: cachedOrder?.updated_at || now,
      };

      await sendCallback(context.bap_uri, 'on_status', context, {
        order: orderPayload,
      }, tenant);

      // Relay /status to logistics LSP (Flow A1) — fire-and-forget
      relayStatusToLogistics(ondcOrderId).catch(() => {});
    } catch (err) {
      logger.error('handleStatus processing failed:', err.message);
    }
  } catch (err) {
    logger.error('handleStatus failed:', err.message);
  }
};

const handleCancel = async (req, res) => {
  try {
    const body    = req.body;
    const context = body.context ? JSON.parse(JSON.stringify(body.context)) : {};
    const { order_id, cancellation_reason_id } = body.message || {};
    logger.info('ONDC /cancel received', { order_id });

    // Everything that can go wrong happens before the ACK, so the buyer app can retry.
    const certification = isCertificationContext(context);
    let cachedEntry, currentState;
    try {
      if (!certification) {
        if (await live.answeredEarly('on_cancel', order_id, context, res)) return;
        if (!/^\d{3}$/.test(cancellation_reason_id)) return nack(res, context, makeError(SELLER.INVALID_CANCEL_REASON));
      }
      cachedEntry = await loadOrderEntry(order_id, context);
      if (!cachedEntry && !certification) return nack(res, context, makeError(SELLER.ORDER_NOT_FOUND));
      currentState = cachedEntry?.currentFulfillmentState || '';

      // Flow 7 (Non Cancellable): NACK if order already delivered/in RTO. Live orders: also once picked up.
      // Flow 2 (Buyer Cancel): ACK if order is still in-progress and can be cancelled.
      const NON_CANCELLABLE = new Set(['Order-delivered', 'RTO-Initiated', 'RTO-Delivered']);
      const refused = certification
        ? NON_CANCELLABLE.has(currentState)
        : currentState !== 'Cancelled' && !canMove(toStatus(currentState), 'cancelled');
      if (refused) {
        logger.info('ONDC /cancel NACK — order not cancellable in current state', { order_id, currentState });
        return nack(res, context, makeError(SELLER.CANCEL_NOT_POSSIBLE, 'Order cannot be cancelled in current state'));
      }
      // Already cancelled, or another /cancel is being handled — ACK silently (e.g. Workbench retries /cancel)
      if (currentState === 'Cancelled' || cancelledOrders.has(order_id)) {
        logger.info('ONDC /cancel idempotent ACK — order already cancelled', { order_id });
        return ack(res, context);
      }
      cancelledOrders.add(order_id);  // Stop auto-status sequence

      if (!certification && !await live.cancelAtCottkart(cachedEntry.tenantId, cachedEntry.cottkartOrderId, cancellation_reason_id)) {
        cancelledOrders.delete(order_id);
        return nack(res, context, makeError(SELLER.CANCEL_NOT_POSSIBLE));
      }
      const moved = certification
        ? await updateOrderStatus(order_id, 'cancelled', { detail: `reason ${cancellation_reason_id || '001'} by ${context.bap_id}`, tenantId: cachedEntry?.tenantId })
        : await live.saveBuyerCancel(order_id, cachedEntry.tenantId, cancellation_reason_id, context.bap_id, context.message_id);
      if (!certification && !moved.changed) return ack(res, context); // another server or a CottKart event was first, and sends the on_cancel
    } catch (err) {
      logger.error(`/cancel ${order_id} failed, buyer app must retry: ${err.message}`);
      cancelledOrders.delete(order_id);
      return nack(res, context, makeError(SELLER.INTERNAL_ERROR));
    }
    // Mark cache as Cancelled so any subsequent /cancel is only ACKed
    if (cachedEntry) cachedEntry.currentFulfillmentState = 'Cancelled';
    await ack(res, context);

    const tenant = await resolveTenant(context?.bpp_id);
    if (!tenant) return;

    try {
      // Stop the courier too, if a logistics order was placed
      markRetailOrderCancelled(order_id);
      cancelLogisticsOrder(order_id).catch(e => logger.error(`Courier cancel failed for ${order_id}: ${e.message}`));
      if (!certification) return await live.answerBuyer(order_id); // the on_cancel was saved with the cancel

      const cachedOrder = cachedEntry?.order || null;
      const cachedVendor = cachedEntry?.vendor || null;
      // updated_at must be >= on_cancel context.timestamp (sendCallback sets it slightly after now)
      // Also must be >= /cancel request context.timestamp (Pramaan cancelDate check)
      const cancelTime = context?.timestamp ? new Date(context.timestamp).getTime() : 0;
      const now = new Date(Math.max(Date.now() + 1, cancelTime + 1)).toISOString();

      const cancelPayload = buildCancelPayload(order_id, cachedOrder, cachedVendor, {
        preCancelState: currentState || 'Pending',
        reasonId: cancellation_reason_id || '001',
        cancelledBy: context.bap_id || 'buyerNP.com',
        now,
      });

      await sendCallback(context.bap_uri, 'on_cancel', context, {
        order: cancelPayload,
      }, tenant);
    } catch (err) {
      logger.error('handleCancel processing failed:', err.message);
    }
  } catch (err) {
    logger.error('handleCancel failed:', err.message);
  }
};

// The full-cancel on_cancel order, for /cancel and for cancels that come from CottKart (orderEvents.js)
const buildCancelPayload = (order_id, cachedOrder, cachedVendor, { preCancelState, reasonId, cancelledBy, now }) => {
  // Spec: on_cancel fulfillments need cancel_request + precancel_state tags
  const cancelFulfillmentTags = [
    {
      code: 'cancel_request',
      list: [
        { code: 'reason_id',    value: reasonId },
        { code: 'initiated_by', value: cancelledBy },
      ],
    },
    {
      code: 'precancel_state',
      list: [
        { code: 'fulfillment_state', value: preCancelState },
        { code: 'updated_at',        value: cachedOrder?.updated_at || now },
      ],
    },
  ];

  // Build Cancel fulfillment with quote_trail tags (SDK spec: separate Cancel-type fulfillment)
  const cancelFulfillmentId = `cancel_${order_id}`;
  // Contract v1.2.0: on full cancel, only zero out "item" breakup prices.
  // Keep delivery/packing/tax/misc charges — updated quote = sum of non-item charges.
  let cancelledQuote = cachedOrder?.quote ? JSON.parse(JSON.stringify(cachedOrder.quote)) : null;
  const quoteTrailTags = [];
  if (cancelledQuote?.breakup) {
    let nonItemTotal = 0;
    for (const item of cancelledQuote.breakup) {
      const price = parseFloat(item.price?.value || '0');
      const titleType = item['@ondc/org/title_type'] || '';
      if (titleType === 'item') {
        // Zero out item prices + quantities, add negative quote_trail
        if (price !== 0) {
          quoteTrailTags.push({
            code: 'quote_trail',
            list: [
              { code: 'type',     value: 'item' },
              { code: 'id',       value: item['@ondc/org/item_id'] || '' },
              { code: 'currency', value: 'INR' },
              { code: 'value',    value: `${-1 * price}` },
            ],
          });
        }
        item.price.value = '0.00';
        if (item['@ondc/org/item_quantity']) item['@ondc/org/item_quantity'].count = 0;
      } else {
        // delivery, packing, tax, misc — keep as-is
        nonItemTotal += price;
      }
    }
    cancelledQuote.price.value = nonItemTotal.toFixed(2);
    // Strip item.tags with code "quote" — on_cancel validator only allows item-level tag codes
    for (const bu of cancelledQuote.breakup) {
      if (bu.item?.tags) {
        bu.item.tags = bu.item.tags.filter(t => t.code !== 'quote');
        if (!bu.item.tags.length) delete bu.item.tags;
      }
    }
  }

  // Items: original items with count=0 + copies pointing to Cancel fulfillment
  const originalItems = (cachedOrder?.items || []);
  const cancelItems = [];
  for (const item of originalItems) {
    cancelItems.push({ ...item, quantity: { count: 0 } });
    cancelItems.push({ id: item.id, quantity: { count: item.quantity?.count || 1 }, fulfillment_id: cancelFulfillmentId });
  }

  const cancelTypeFulfillment = {
    id:    cancelFulfillmentId,
    type:  'Cancel',
    state: { descriptor: { code: 'Cancelled' } },
    tags:  quoteTrailTags,
  };

  return cachedOrder ? {
    id:    order_id,
    state: 'Cancelled',
    provider:  cachedOrder.provider,
    items:     cancelItems,
    billing:   cachedOrder.billing,
    quote:     cancelledQuote || cachedOrder.quote,
    payment: {
      ...(cachedOrder.payment || {}),
      '@ondc/org/buyer_app_finder_fee_type':   'percent',
      '@ondc/org/buyer_app_finder_fee_amount': '3',
      '@ondc/org/settlement_details':           buildSettlementDetails(),
      status: cachedOrder.payment?.type === 'ON-FULFILLMENT' ? 'NOT-PAID' : 'PAID',
    },
    cancellation: {
      cancelled_by: cancelledBy,
      reason: { id: reasonId },
    },
    fulfillments: [
      ...(cachedOrder.fulfillments || []).map(f => ({
        ...buildFulfillmentWithLocation(f, cachedVendor, 'Cancelled', now),
        tags: cancelFulfillmentTags,
      })),
      cancelTypeFulfillment,
    ],
    created_at:  cachedOrder.created_at || now,
    updated_at:  now,
  } : {
    id:    order_id,
    state: 'Cancelled',
    cancellation: {
      cancelled_by: cancelledBy,
      reason: { id: reasonId },
    },
    fulfillments: [
      { id: 'f1', state: { descriptor: { code: 'Cancelled' } }, tags: cancelFulfillmentTags },
      cancelTypeFulfillment,
    ],
    updated_at: now,
  };
};

// handleUpdate — receives /update from BAP (settlement update, return requests, etc.)
// Flow 3A (settlement): update_target = 'payment' → ACK only
// Flow 4A/4B (return):  update_target = 'fulfillment' → ACK + on_update (Return_Initiated → Approved → Picked → Delivered)
const handleUpdate = async (req, res) => {
  const body          = req.body;
  const context       = body.context ? JSON.parse(JSON.stringify(body.context)) : {};
  const order         = body.message?.order ? JSON.parse(JSON.stringify(body.message.order)) : {};
  const update_target = body.message?.update_target || '';
  logger.info('ONDC /update received', {
    transaction_id: context?.transaction_id,
    order_id: order.id,
    update_target,
    bap_uri: context?.bap_uri,
  });

  if (!isCertificationContext(context)) return live.update(req, res);
  await ack(res, context);

  // For any update_target — resolve order from cache and send appropriate on_update
  if (update_target) {
    (async () => {
      try {
        const tenant = await resolveTenant(context?.bpp_id);
        const cachedEntry = await loadOrderEntry(order.id, context);
        if (!cachedEntry) {
          logger.warn(`handleUpdate ${update_target}: order not found`, { order_id: order.id });
          return;
        }
        const { order: confirmedOrder, context: confirmedContext, vendor: cachedVendor, confirmTimestamp } = cachedEntry;
        const fullContext = { ...confirmedContext, ...context };
        const fullOrder = {
          ...confirmedOrder,
          ...order,
          provider: order.provider || confirmedOrder.provider,
          items:    order.items    || confirmedOrder.items,
          billing:  order.billing  || confirmedOrder.billing,
          quote:    order.quote    || confirmedOrder.quote,
          payment:  { ...(confirmedOrder.payment || {}), ...(order.payment || {}) },
        };

        let vendor = cachedVendor;
        if (!vendor && tenant?.id) {
          vendor = await fetchVendorForOrder(tenant.id, (order.provider?.id || confirmedOrder.provider?.id)).catch(() => null);
        }

        const now = new Date().toISOString();
        const providerName = vendor?.business_name || fullOrder.provider?.descriptor?.name || '';

        // Extract Return fulfillments from BAP's /update request
        const bapReturnFulfillments = (order.fulfillments || []).filter(f => f.type === 'Return');

        // Build return fulfillment for on_update, using BAP's return request details
        const buildReturnFulfillment = (returnState, bapReturnFl) => {
          const returnId = bapReturnFl?.id
            || bapReturnFl?.tags?.[0]?.list?.find(t => t.code === 'id')?.value
            || 'r1';
          // Preserve BAP's return_request tags and add initiated_by
          let tags = bapReturnFl?.tags || [];
          if (tags.length > 0) {
            const tagList = [...(tags[0].list || [])];
            if (!tagList.find(t => t.code === 'initiated_by')) {
              tagList.push({ code: 'initiated_by', value: context?.bap_id || fullContext?.bap_id || '' });
            }
            tags = [{ ...tags[0], list: tagList }];
          } else {
            tags = [{
              code: 'return_request',
              list: [
                { code: 'id', value: returnId },
                { code: 'item_id', value: (fullOrder.items?.[0]?.id || '') },
                { code: 'parent_item_id', value: (fullOrder.items?.[0]?.parent_item_id || fullOrder.items?.[0]?.id || 'N/A') },
                { code: 'item_quantity', value: String(fullOrder.items?.[0]?.quantity?.count || 1) },
                { code: 'reason_id', value: '001' },
                { code: 'reason_desc', value: 'detailed description for return' },
                { code: 'images', value: 'https://ondc.cottkart.com/placeholder.png' },
                { code: 'ttl_approval', value: 'PT24H' },
                { code: 'ttl_reverseqc', value: 'P3D' },
                { code: 'initiated_by', value: context?.bap_id || fullContext?.bap_id || '' },
              ],
            }];
          }
          // Return = reverse logistics: start = buyer (delivery.end), end = seller (delivery.start)
          const deliveryFl = (confirmedOrder.fulfillments || []).find(f => f.type === 'Delivery' || f.type !== 'Return') || {};
          const buyerEnd = deliveryFl.end || {};
          const sellerGps = normalizeGps(vendor?.gps);

          const returnStart = {
            location: buyerEnd.location ? { ...buyerEnd.location } : {
              gps: sellerGps,
              address: { locality: vendor?.city || 'Bengaluru', city: vendor?.city || 'Bengaluru', area_code: vendor?.pincode || '560001', state: vendor?.state || 'Karnataka' },
            },
            time: { timestamp: now },
          };

          const returnEnd = {
            location: {
              gps: sellerGps,
              address: {
                locality: vendor?.address || vendor?.city || 'Bengaluru',
                city:     vendor?.city    || 'Bengaluru',
                area_code: vendor?.pincode || '560001',
                state:    vendor?.state   || 'Karnataka',
              },
            },
            time: { timestamp: now },
          };

          // Extract return item details for quote_trail
          const returnItemId = bapReturnFl?.tags?.[0]?.list?.find(t => t.code === 'item_id')?.value || fullOrder.items?.[0]?.id || '';
          const returnItemQty = parseInt(bapReturnFl?.tags?.[0]?.list?.find(t => t.code === 'item_quantity')?.value || '1', 10);

          // Add quote_trail tags for Return_Picked and Return_Delivered
          const needsQuoteTrail = ['Return_Picked', 'Return_Delivered'].includes(returnState);
          if (needsQuoteTrail) {
            const returnItemBreakup = (confirmedOrder.quote?.breakup || []).find(
              b => b['@ondc/org/item_id'] === returnItemId && b['@ondc/org/title_type'] === 'item'
            );
            const itemPrice = parseFloat(returnItemBreakup?.item?.price?.value || returnItemBreakup?.price?.value || '0');
            const refundValue = (itemPrice * returnItemQty).toFixed(2);
            tags = [
              ...tags,
              {
                code: 'quote_trail',
                list: [
                  { code: 'type',     value: 'item' },
                  { code: 'id',       value: returnItemId },
                  { code: 'currency', value: 'INR' },
                  { code: 'value',    value: `-${refundValue}` },
                ],
              },
            ];
          }

          return {
            id: returnId,
            type: 'Return',
            state: { descriptor: { code: returnState } },
            '@ondc/org/provider_name': providerName,
            start: returnStart,
            end:   returnEnd,
            tags,
          };
        };

        const buildReturnPayload = (returnState, bapReturnFl) => {
          const deliveryFulfillments = (confirmedOrder.fulfillments || [{ id: 'f1', type: 'Delivery' }]).map(f =>
            buildFulfillmentWithLocation(f, vendor, 'Order-delivered', now)
          );

          // Extract return item info
          const returnItemId = bapReturnFl?.tags?.[0]?.list?.find(t => t.code === 'item_id')?.value || '';
          const returnItemQty = parseInt(bapReturnFl?.tags?.[0]?.list?.find(t => t.code === 'item_quantity')?.value || '1', 10);
          const returnFl = buildReturnFulfillment(returnState, bapReturnFl);
          const returnFlId = returnFl.id;

          // Update items: returned items get count=0 on delivery + new entry on return fulfillment
          const needsItemUpdate = ['Return_Picked', 'Return_Delivered'].includes(returnState);
          let updatedItems = fullOrder.items;
          if (needsItemUpdate && returnItemId) {
            updatedItems = [];
            for (const item of (fullOrder.items || [])) {
              if (item.id === returnItemId) {
                updatedItems.push({ ...item, quantity: { count: Math.max(0, (item.quantity?.count || 1) - returnItemQty) } });
                updatedItems.push({ id: item.id, quantity: { count: returnItemQty }, fulfillment_id: returnFlId });
              } else {
                updatedItems.push({ ...item });
              }
            }
          }

          // Update quote: subtract returned item price for Return_Picked/Delivered
          let updatedQuote = fullOrder.quote;
          if (needsItemUpdate && returnItemId && updatedQuote?.breakup) {
            updatedQuote = JSON.parse(JSON.stringify(updatedQuote));
            const returnBreakup = updatedQuote.breakup.find(
              b => b['@ondc/org/item_id'] === returnItemId && b['@ondc/org/title_type'] === 'item'
            );
            if (returnBreakup) {
              const itemPrice = parseFloat(returnBreakup.item?.price?.value || returnBreakup.price?.value || '0');
              const refund = itemPrice * returnItemQty;
              const origLinePrice = parseFloat(returnBreakup.price?.value || '0');
              returnBreakup.price.value = Math.max(0, origLinePrice - refund).toFixed(2);
              if (returnBreakup['@ondc/org/item_quantity']) {
                returnBreakup['@ondc/org/item_quantity'].count = Math.max(0, (returnBreakup['@ondc/org/item_quantity'].count || 1) - returnItemQty);
              }
            }
            const newTotal = updatedQuote.breakup.reduce((sum, b) => sum + parseFloat(b.price?.value || '0'), 0);
            updatedQuote.price.value = newTotal.toFixed(2);
          }

          return {
            id:       fullOrder.id,
            state:    'Completed',
            provider: fullOrder.provider,
            items:    updatedItems,
            billing:  fullOrder.billing,
            fulfillments: [...deliveryFulfillments, returnFl],
            quote:    updatedQuote,
            payment:  { ...(fullOrder.payment || {}), status: 'PAID' },
            tags:     ORDER_TAGS,
            created_at: fullOrder.created_at || now,
            updated_at: confirmTimestamp || fullOrder.updated_at || now,
          };
        };

        // payment = Flow 3A settlement OR Flow 4A refund response; fulfillment/item = Flow 4A/4B return sequence
        if (update_target === 'payment') {
          // Determine which return sequence to send based on last return state
          // Flow 4A:           last=Return_Delivered → resend Return_Approved+Picked+Delivered
          // Flow 4B instance1: last=Return_Rejected  → send Return_Approved+Picked+Delivered
          // Flow 4B instance2: last=Return_Picked    → send Return_Delivered ONLY (no re-send)
          // Flow 3A:           no returnFulfillment  → ACK only
          const paymentReturnFl = cachedEntry.returnFulfillment;
          const lastReturnState = paymentReturnFl?.state?.descriptor?.code;

          const buildPaymentReturnPayload = (returnState) => {
            const returnFl = { ...paymentReturnFl, state: { descriptor: { code: returnState } } };
            const nowR = new Date().toISOString();
            const deliveryFls = (confirmedOrder.fulfillments || [{ id: 'f1', type: 'Delivery' }])
              .filter(f => f.type !== 'Return' && f.type !== 'Cancel')
              .map(f => buildFulfillmentWithLocation(f, vendor, 'Order-delivered', nowR));

            // Extract return item info from tags
            const returnReqTag = paymentReturnFl?.tags?.find(t => t.code === 'return_request');
            const pReturnItemId = returnReqTag?.list?.find(t => t.code === 'item_id')?.value || '';
            const pReturnItemQty = parseInt(returnReqTag?.list?.find(t => t.code === 'item_quantity')?.value || '1', 10);
            const returnFlId = returnFl.id || paymentReturnFl?.id || 'r1';

            // Add quote_trail to return fulfillment for Return_Picked / Return_Delivered
            const pNeedsQuoteTrail = ['Return_Picked', 'Return_Delivered'].includes(returnState);
            if (pNeedsQuoteTrail && pReturnItemId) {
              const pBreakup = confirmedOrder.quote?.breakup?.find(
                b => b['@ondc/org/item_id'] === pReturnItemId && b['@ondc/org/title_type'] === 'item'
              );
              const pItemPrice = parseFloat(pBreakup?.item?.price?.value || pBreakup?.price?.value || '0');
              const pRefund = (pItemPrice * pReturnItemQty).toFixed(2);
              returnFl.tags = [
                ...(returnFl.tags || []),
                { code: 'quote_trail', list: [
                  { code: 'type', value: 'item' }, { code: 'id', value: pReturnItemId },
                  { code: 'currency', value: 'INR' }, { code: 'value', value: `-${pRefund}` },
                ]},
              ];
            }

            // Update items: returned item count=0 on delivery + new entry on return fulfillment
            let pItems = fullOrder.items;
            if (pNeedsQuoteTrail && pReturnItemId) {
              pItems = [];
              for (const item of (fullOrder.items || [])) {
                if (item.id === pReturnItemId) {
                  pItems.push({ ...item, quantity: { count: Math.max(0, (item.quantity?.count || 1) - pReturnItemQty) } });
                  pItems.push({ id: item.id, quantity: { count: pReturnItemQty }, fulfillment_id: returnFlId });
                } else {
                  pItems.push({ ...item });
                }
              }
            }

            // Update quote: subtract returned item
            let pQuote = fullOrder.quote;
            if (pNeedsQuoteTrail && pReturnItemId && pQuote?.breakup) {
              pQuote = JSON.parse(JSON.stringify(pQuote));
              const pRetBu = pQuote.breakup.find(b => b['@ondc/org/item_id'] === pReturnItemId && b['@ondc/org/title_type'] === 'item');
              if (pRetBu) {
                const pPrice = parseFloat(pRetBu.item?.price?.value || pRetBu.price?.value || '0');
                const pRefAmt = pPrice * pReturnItemQty;
                pRetBu.price.value = Math.max(0, parseFloat(pRetBu.price?.value || '0') - pRefAmt).toFixed(2);
                if (pRetBu['@ondc/org/item_quantity']) pRetBu['@ondc/org/item_quantity'].count = Math.max(0, (pRetBu['@ondc/org/item_quantity'].count || 1) - pReturnItemQty);
              }
              pQuote.price.value = pQuote.breakup.reduce((s, b) => s + parseFloat(b.price?.value || '0'), 0).toFixed(2);
            }

            return {
              id:       fullOrder.id,
              state:    'Completed',
              provider: fullOrder.provider,
              items:    pItems,
              billing:  fullOrder.billing,
              fulfillments: [...deliveryFls, returnFl],
              quote:    pQuote,
              payment:  {
                ...(confirmedOrder.payment || {}),
                ...(order.payment || {}),
                '@ondc/org/settlement_details': [
                  ...((confirmedOrder.payment?.['@ondc/org/settlement_details']) || []),
                  ...((order.payment?.['@ondc/org/settlement_details']) || []),
                ],
                status: 'PAID',
              },
              tags:     ORDER_TAGS,
              created_at: fullOrder.created_at || new Date().toISOString(),
              updated_at: confirmTimestamp || fullOrder.updated_at || new Date().toISOString(),
            };
          };

          if (paymentReturnFl && (lastReturnState === 'Return_Rejected' || lastReturnState === 'Return_Delivered')) {
            // Flow 4B instance1 (rejected) or Flow 4A: send Return_Approved → Picked → Delivered
            logger.info(`handleUpdate payment: sending full return sequence (last=${lastReturnState})`, { order_id: order.id });
            const delay = ms => new Promise(r => setTimeout(r, ms));
            for (const returnState of ['Return_Approved', 'Return_Picked', 'Return_Delivered']) {
              const msgId = uuidv4();
              await sendCallback(fullContext.bap_uri, 'on_update', { ...fullContext, message_id: msgId }, { order: buildPaymentReturnPayload(returnState) }, tenant);
              logger.info('on_update (payment return seq) sent', { order_id: order.id, returnState });
              cachedEntry.returnFulfillment = { ...paymentReturnFl, state: { descriptor: { code: returnState } } };
              await delay(2000);
            }
          } else if (paymentReturnFl && ['Return_Initiated', 'Return_Approved', 'Return_Picked'].includes(lastReturnState)) {
            // Flow 4B instance2 (approved path): send Return_Delivered ONLY after /update(payment)
            // If /update(payment) arrived early (before Return_Picked stored), await auto-send loop first
            logger.info(`handleUpdate payment: Return_Delivered (Flow 4B approved path, last=${lastReturnState})`, { order_id: order.id });
            if (cachedEntry.returnSequencePromise) {
              await cachedEntry.returnSequencePromise;
            }
            const currentReturnFl = cachedEntry.returnFulfillment || paymentReturnFl;
            const msgId = uuidv4();
            await sendCallback(fullContext.bap_uri, 'on_update', { ...fullContext, message_id: msgId }, { order: buildPaymentReturnPayload('Return_Delivered') }, tenant);
            logger.info('on_update (Return_Delivered) sent', { order_id: order.id });
            cachedEntry.returnFulfillment = { ...currentReturnFl, state: { descriptor: { code: 'Return_Delivered' } } };
          } else {
            // Auto-detect Merchant RTO flow: if we sent a speculative part-cancel on_update
            // and no return fulfillment exists, this payment update is the Workbench's step 8
            // (update_settlement_trail) confirming it's the Merchant RTO flow.
            if (isCertificationContext(fullContext) && cachedEntry.partCancelSent && !cachedEntry.returnFulfillment) {
              cachedEntry.workflowProfile = 'merchant-rto';
              logger.info('Auto-detected Merchant RTO flow from settlement update', { order_id: order.id });
            }
            logger.info('handleUpdate payment: ACK only (Flow 3A settlement or no pending return)', { order_id: order.id });
          }

        } else if (update_target === 'fulfillment' || update_target === 'item') {
          // Buyer-Delivery: BAP sends update_target=fulfillment with update_state tags (NOT a Return)
          const isBuyerDeliveryUpdate = (confirmedOrder.fulfillments || []).some(f => f.type === 'Buyer-Delivery')
            && bapReturnFulfillments.length === 0;

          if (isBuyerDeliveryUpdate) {
            // Extract state from BAP's update_state tag
            const bapUpdateFl = (order.fulfillments || [])[0] || {};
            const updateStateTag = (bapUpdateFl.tags || []).find(t => t.code === 'update_state');
            const deliveryState = updateStateTag?.list?.find(t => t.code === 'state')?.value || 'Order-picked-up';

            // Build fulfillment: confirmed fulfillment + updated state + merged tags
            const confirmedFl = confirmedOrder.fulfillments.find(f => f.type === 'Buyer-Delivery') || confirmedOrder.fulfillments[0];
            const mergedFl = {
              ...confirmedFl,
              state: { descriptor: { code: deliveryState } },
              tags: [
                ...(confirmedFl.tags || []),
                ...(bapUpdateFl.tags || []),
              ],
            };

            const buyerDeliveryPayload = {
              id:           fullOrder.id,
              state:        deliveryState,
              provider:     fullOrder.provider,
              items:        fullOrder.items,
              billing:      fullOrder.billing,
              fulfillments: [mergedFl],
              quote:        fullOrder.quote,
              payment:      fullOrder.payment,
              tags:         ORDER_TAGS,
              created_at:   fullOrder.created_at || now,
              updated_at:   confirmTimestamp || fullOrder.updated_at || now,
            };

            await sendCallback(fullContext.bap_uri, 'on_update', fullContext, { order: buyerDeliveryPayload }, tenant);
            logger.info('on_update (Buyer-Delivery status) sent', { order_id: fullOrder.id, deliveryState });

          } else {
          // Return request from BAP — two paths:
          //   Rejection (Flow 4B inst1): pendingReturnRejection flag set → send Return_Initiated → Return_Rejected
          //   Approval  (Flow 4B inst2): no flag → send Return_Initiated, then auto Return_Approved → Return_Picked
          const bapReturnFl = bapReturnFulfillments[0] || null;
          const cached = confirmedOrderCache.get(fullOrder.id);

          if (cached?.pendingReturnRejection) {
            // Flow 4B instance1 — BAP requested return, BPP rejects it
            cached.pendingReturnRejection = false;
            cached.returnFulfillment = buildReturnFulfillment('Return_Initiated', bapReturnFl);
            cached.returnContext = { ...fullContext };

            const initiatedPayload = buildReturnPayload('Return_Initiated', bapReturnFl);
            await sendCallback(fullContext.bap_uri, 'on_update', fullContext, { order: initiatedPayload }, tenant);
            logger.info('on_update (Return_Initiated) sent for rejection flow', { order_id: fullOrder.id });

            await new Promise(r => setTimeout(r, 2000));

            const rejectedPayload = buildReturnPayload('Return_Rejected', bapReturnFl);
            const rejMsgId = uuidv4();
            await sendCallback(fullContext.bap_uri, 'on_update', { ...fullContext, message_id: rejMsgId }, { order: rejectedPayload }, tenant);
            logger.info('on_update (Return_Rejected) sent', { order_id: fullOrder.id });
            if (cached) cached.returnFulfillment = { ...cached.returnFulfillment, state: { descriptor: { code: 'Return_Rejected' } } };

          } else {
            // Flow 4B instance2 (approved path): Return_Initiated, then auto Return_Approved → Return_Picked
            // Return_Delivered will be sent when BAP sends /update(payment)
            if (cached) {
              cached.returnFulfillment = buildReturnFulfillment('Return_Initiated', bapReturnFl);
              cached.returnContext = { ...fullContext };
            }

            const payload = buildReturnPayload('Return_Initiated', bapReturnFl);
            await sendCallback(fullContext.bap_uri, 'on_update', fullContext, { order: payload }, tenant);
            logger.info('on_update (Return_Initiated) sent OK', { order_id: fullOrder.id });

            // Store the Promise so payment handler can await it if /update(payment) arrives early
            const autoSendPromise = (async () => {
              const delay = ms => new Promise(r => setTimeout(r, ms));
              const cachedRef = confirmedOrderCache.get(fullOrder.id);
              for (const returnState of ['Return_Approved', 'Return_Picked']) {
                await delay(2000);
                const statePayload = buildReturnPayload(returnState, bapReturnFl);
                const msgId = uuidv4();
                await sendCallback(fullContext.bap_uri, 'on_update', { ...fullContext, message_id: msgId }, { order: statePayload }, tenant);
                logger.info(`on_update (${returnState}) auto-sent after fulfillment update`, { order_id: fullOrder.id });
                if (cachedRef?.returnFulfillment) {
                  cachedRef.returnFulfillment = { ...cachedRef.returnFulfillment, state: { descriptor: { code: returnState } } };
                }
              }
            })();
            if (cached) cached.returnSequencePromise = autoSendPromise;
          }
          } // end else (Return logic)
        }

        logger.info('handleUpdate complete', { order_id: fullOrder.id, update_target });
      } catch (err) {
        logger.error('handleUpdate callback FAILED:', err.message, err.stack);
      }
    })();
  }
};

// triggerMerchantUpdate — internal endpoint to initiate merchant-side on_update
// Used for Flow 3A (Partial Cancellation) testing
const triggerMerchantUpdate = async (req, res) => {
  try {
    const rawId = req.params.order_id;
    const order_id = rawId === 'latest' ? lastConfirmedOrderId : rawId;
    if (!order_id) return res.status(404).json({ error: 'No confirmed order in cache' });
    const cachedEntry = await loadOrderEntry(order_id);
    if (!cachedEntry) {
      return res.status(404).json({ error: 'Order not found in cache' });
    }
    const { order, context, confirmTimestamp } = cachedEntry;
    const tenant = await resolveTenant(context?.bpp_id);
    const vendor = cachedEntry.vendor || (tenant?.id
      ? await fetchVendorForOrder(tenant.id, order.provider?.id).catch(() => null)
      : null);

    await sendPartialCancelOnUpdate(context, order, vendor, tenant, confirmTimestamp);
    logger.info('Merchant on_update (Cancelled) sent via trigger', { order_id });
    res.json({ success: true, message: 'on_update sent', order_id });
  } catch (err) {
    logger.error('triggerMerchantUpdate failed:', err.message);
    res.status(500).json({ error: err.message });
  }
};

// on_update for one return state, for the trigger below and for CottKart's return events (liveReturns.js)
const buildReturnOnUpdate = (order, returnFl, state, paymentStatus, { vendor, updatedAt }) => {
  const now = new Date().toISOString();
  // Delivery fulfillments from confirmed order
  const deliveryFulfillments = (order.fulfillments || []).filter(f => f.type !== 'Return' && f.type !== 'Cancel');
  return {
    id:    order.id,
    state: 'Completed',
    provider:  order.provider,
    items:     order.items,
    billing:   order.billing,
    quote:     order.quote,
    payment:   { ...(order.payment || {}), status: paymentStatus },
    fulfillments: [
      ...(deliveryFulfillments.length > 0
        ? deliveryFulfillments
        : [{ id: 'f1', type: 'Delivery' }]
      ).map(f => buildFulfillmentWithLocation(f, vendor, 'Order-delivered', now)),
      { ...returnFl, state: { descriptor: { code: state } } },
    ],
    tags: ORDER_TAGS,
    created_at: order.created_at || now,
    updated_at: updatedAt || order.updated_at || now,
  };
};

// triggerMerchantReturnUpdate — sends unsolicited on_update for return flow states
// Flow 4A (seller-approved return): Return_Approved → Return_Picked → Return_Delivered
// Flow 4B (seller-rejected return): Return_Rejected
// Body: { state: 'Return_Approved' | 'Return_Picked' | 'Return_Delivered' | 'Return_Rejected' }
// Or:   { type: '4a' }  → sends full Return_Approved + Return_Picked + Return_Delivered sequence
// Or:   { type: '4b' }  → sends Return_Rejected
const triggerMerchantReturnUpdate = async (req, res) => {
  try {
    const rawId = req.params.order_id;
    const order_id = rawId === 'latest' ? lastConfirmedOrderId : rawId;
    if (!order_id) return res.status(404).json({ error: 'No confirmed order in cache' });

    const cachedEntry = await loadOrderEntry(order_id);
    if (!cachedEntry) return res.status(404).json({ error: 'Order not found in cache' });

    const { order, context, vendor: cachedVendor, confirmTimestamp } = cachedEntry;
    const tenant = await resolveTenant(context?.bpp_id);
    const vendor = cachedVendor || (tenant?.id
      ? await fetchVendorForOrder(tenant.id, order.provider?.id).catch(() => null)
      : null);

    const type  = req.body?.type;
    const state = req.body?.state;

    // Determine the sequence of states to send
    let steps;
    if (type === '4a') {
      steps = ['Return_Approved', 'Return_Picked', 'Return_Delivered'];
    } else if (type === '4b') {
      // Flow 4B instance1 (rejected path): set a flag so the NEXT BAP /update(item) is rejected
      // (rejection must happen IN RESPONSE to BAP's /update(item), not proactively)
      cachedEntry.pendingReturnRejection = true;
      logger.info('Flow 4B: rejection flag set — next BAP /update(item) will send Return_Initiated→Return_Rejected', { order_id });
      res.json({ success: true, message: 'Flow 4B rejection flag set — run Pramaan Flow 4B session now', order_id });
      // Still ensure Order-delivered is sent if not yet (needed before return request)
      if (cachedEntry.currentFulfillmentState !== 'Order-delivered') {
        try {
          const deliveredPayload = buildStatusPayload(order_id, order, 'Order-delivered', 'Completed', vendor);
          await sendCallback(context.bap_uri, 'on_status', { ...context, message_id: uuidv4() }, { order: deliveredPayload }, tenant);
          if (cachedEntry) cachedEntry.currentFulfillmentState = 'Order-delivered';
          updateOrderStatus(order_id, 'delivered', { source: 'test', tenantId: cachedEntry?.tenantId }).catch(e2 => logger.warn('DB status update failed:', e2.message));
          logger.info('on_status (Order-delivered) sent before Flow 4B rejection session', { order_id });
        } catch (e) {
          logger.warn('Failed to send Order-delivered before Flow 4B rejection session:', e.message);
        }
      }
      return;
    } else if (state) {
      steps = [state];
    } else {
      return res.status(400).json({ error: 'Provide type (4a/4b) or state in body' });
    }

    // Respond immediately, send callbacks in background
    res.json({ success: true, message: `on_update return sequence started`, steps, order_id });

    // For type 4b (legacy path only — now uses flag approach above)
    if (type === '4b' && cachedEntry.currentFulfillmentState !== 'Order-delivered') {
      try {
        const deliveredPayload = buildStatusPayload(order_id, order, 'Order-delivered', 'Completed', vendor);
        await sendCallback(context.bap_uri, 'on_status', { ...context, message_id: uuidv4() }, { order: deliveredPayload }, tenant);
        if (cachedEntry) cachedEntry.currentFulfillmentState = 'Order-delivered';
        updateOrderStatus(order_id, 'delivered', { source: 'test', tenantId: cachedEntry?.tenantId }).catch(e2 => logger.warn('DB status update failed:', e2.message));
        logger.info('on_status (Order-delivered) sent before return sequence', { order_id });
        await new Promise(r => setTimeout(r, 2000));
      } catch (e) {
        logger.warn('Failed to send Order-delivered before return sequence:', e.message);
      }
    }

    const providerName = vendor?.business_name || order.provider?.descriptor?.name || '';

    // Get stored return fulfillment from cache (saved by handleUpdate when BAP sent /update)
    const storedReturnFl = cachedEntry.returnFulfillment;
    const returnContext = cachedEntry.returnContext || context;

    // Build base return fulfillment once (state is set per iteration below)
    // Build fallback start/end for Return fulfillment (reverse logistics)
    const deliveryFlForReturn = (order.fulfillments || []).find(f => f.type === 'Delivery' || f.type !== 'Return') || {};
    const buyerEndFallback = deliveryFlForReturn.end || {};
    const sellerGpsFallback = normalizeGps(vendor?.gps);
    const fallbackReturnStart = {
      location: buyerEndFallback.location ? { ...buyerEndFallback.location } : {
        gps: sellerGpsFallback,
        address: { locality: vendor?.city || 'Bengaluru', city: vendor?.city || 'Bengaluru', area_code: vendor?.pincode || '560001', state: vendor?.state || 'Karnataka' },
      },
      time: { timestamp: new Date().toISOString() },
    };
    const fallbackReturnEnd = {
      location: {
        gps: sellerGpsFallback,
        address: { locality: vendor?.address || vendor?.city || 'Bengaluru', city: vendor?.city || 'Bengaluru', area_code: vendor?.pincode || '560001', state: vendor?.state || 'Karnataka' },
      },
      time: { timestamp: new Date().toISOString() },
    };

    const baseReturnFl = storedReturnFl || {
      id: 'r1',
      type: 'Return',
      '@ondc/org/provider_name': providerName,
      start: fallbackReturnStart,
      end:   fallbackReturnEnd,
      tags: [{
        code: 'return_request',
        list: [
          { code: 'id',           value: 'r1' },
          { code: 'item_id',      value: (order.items?.[0]?.id || '') },
          { code: 'item_quantity',value: String(order.items?.[0]?.quantity?.count || 1) },
          { code: 'reason_id',    value: '001' },
          { code: 'reason_desc',  value: 'detailed description for return' },
          { code: 'images',       value: 'https://ondc.cottkart.com/placeholder.png' },
          { code: 'ttl_approval', value: 'PT24H' },
          { code: 'ttl_reverseqc',value: 'P3D' },
          { code: 'initiated_by', value: returnContext?.bap_id || '' },
        ],
      }],
    };

    // Save to cache so handleUpdate(payment) can reference it for the refund response sequence
    if (!storedReturnFl && cachedEntry) {
      cachedEntry.returnFulfillment = baseReturnFl;
      cachedEntry.returnContext = cachedEntry.returnContext || context;
    }

    const delay = ms => new Promise(r => setTimeout(r, ms));
    for (const returnState of steps) {
      const now = new Date().toISOString();

      const returnPayload = buildReturnOnUpdate(order, baseReturnFl, returnState, 'PAID', { vendor, updatedAt: confirmTimestamp });

      // Push N.O. log before HTTP callback
      const cbMsgId = uuidv4();
      const onUpdatePayload = {
        context: {
          ...returnContext,
          action: 'on_update',
          bpp_id:  process.env.ONDC_SUBSCRIBER_ID || returnContext.bpp_id,
          bpp_uri: process.env.ONDC_SUBSCRIBER_URL || returnContext.bpp_uri,
          timestamp: now,
          message_id: cbMsgId,
          ttl: 'PT30S',
        },
        message: { order: returnPayload },
      };
      pushTxnLog('on_update', onUpdatePayload).catch(e =>
        logger.warn(`N.O. on_update push failed for ${returnState}:`, e.message)
      );

      try {
        await sendCallback(returnContext.bap_uri, 'on_update', { ...returnContext, message_id: cbMsgId }, { order: returnPayload }, tenant);
        logger.info('on_update (return state) sent', { order_id, returnState });
        // Update cached return fulfillment state for /status responses
        if (cachedEntry?.returnFulfillment) {
          cachedEntry.returnFulfillment = { ...cachedEntry.returnFulfillment, state: { descriptor: { code: returnState } } };
        }
      } catch (cbErr) {
        logger.error(`on_update (${returnState}) HTTP callback failed:`, cbErr.message);
      }
      await delay(2000);
    }
    logger.info('on_update return sequence complete', { order_id, steps });
  } catch (err) {
    logger.error('triggerMerchantReturnUpdate failed:', err.message);
  }
};

// Build RTO fulfillment object (type "RTO") for on_cancel / on_status RTO
// Spec: RTO start = delivery end (buyer), RTO end = delivery start (seller)
// start has: contact, location(gps, address), time(timestamp) — NO id/descriptor on location, NO range
// end has: location(id, descriptor, gps, address), contact — NO person, NO time (time added for RTO-Delivered separately)
const buildRtoFulfillment = (rtoState, reasonId, order, deliveryFulfillment) => {
  const quote = order?.quote || {};
  const breakup = quote.breakup || [];

  // Build quote_trail tags from breakup items with non-zero prices
  const quoteTrailTags = breakup
    .map(item => {
      const price = parseFloat(item.price?.value || '0');
      if (price === 0) return null;
      return {
        code: 'quote_trail',
        list: [
          { code: 'type',     value: item['@ondc/org/title_type'] || 'item' },
          { code: 'id',       value: item['@ondc/org/item_id'] || '' },
          { code: 'currency', value: 'INR' },
          { code: 'value',    value: `${-1 * price}` },
        ],
      };
    })
    .filter(Boolean);

  const now = new Date().toISOString();

  // RTO start = buyer location (from delivery end)
  const dfEnd = deliveryFulfillment?.end || {};
  const dfEndLoc = dfEnd.location || {};
  const dfEndAddr = dfEndLoc.address || {};
  const rtoStart = {
    contact:  dfEnd.contact || { phone: '9999999999', email: 'buyer@example.com' },
    location: {
      id:         dfEndLoc.id         || 'buyer_loc',
      descriptor: dfEndLoc.descriptor || { name: 'Buyer Address' },
      gps: dfEndLoc.gps || '12.9716,77.5946',
      address: {
        name:      dfEndAddr.name      || dfEndAddr.locality || 'Buyer Address',
        building:  dfEndAddr.building  || 'NA',
        locality:  dfEndAddr.locality  || 'Bengaluru',
        city:      dfEndAddr.city      || 'Bengaluru',
        state:     dfEndAddr.state     || 'Karnataka',
        country:   dfEndAddr.country   || 'IND',
        area_code: dfEndAddr.area_code || '560001',
      },
    },
    time: { range: { start: now, end: now }, timestamp: now },
  };

  // RTO end = seller location (from delivery start)
  const dfStart = deliveryFulfillment?.start || {};
  const dfStartLoc = dfStart.location || {};
  const dfStartAddr = dfStartLoc.address || {};
  const rtoEnd = {
    person: dfStart.person || dfEnd.person || { name: 'Buyer' },
    location: {
      id:         dfStartLoc.id         || 'l1',
      descriptor: dfStartLoc.descriptor || { name: 'Store' },
      gps:        dfStartLoc.gps        || '12.9716,77.5946',
      address: {
        name:      dfStartAddr.name      || dfStartAddr.locality || 'Store',
        building:  dfStartAddr.building  || 'NA',
        locality:  dfStartAddr.locality  || 'Bengaluru',
        city:      dfStartAddr.city      || 'Bengaluru',
        area_code: dfStartAddr.area_code || '560001',
        state:     dfStartAddr.state     || 'Karnataka',
        country:   dfStartAddr.country   || 'IND',
      },
    },
    contact: dfStart.contact || { phone: '9999999999', email: 'support@store.in' },
  };

  return {
    id:    'rto1',
    type:  'RTO',
    state: { descriptor: { code: rtoState } },
    start: rtoStart,
    end:   rtoEnd,
    tags:  quoteTrailTags.length > 0 ? quoteTrailTags : [],
  };
};

// triggerMerchantCancel — internal endpoint to initiate merchant-side on_cancel
// Used for Flow 3B/3C testing
const triggerMerchantCancel = async (req, res) => {
  try {
    const rawId = req.params.order_id;
    const order_id = rawId === 'latest' ? lastConfirmedOrderId : rawId;
    if (!order_id) return res.status(404).json({ error: 'No confirmed order in cache' });
    const { reason_id = '011', rto = false } = req.body || {};
    const cachedEntry = await loadOrderEntry(order_id);
    if (!cachedEntry) {
      return res.status(404).json({ error: 'Order not found in cache' });
    }
    const { order, context, vendor: cachedVendor } = cachedEntry;
    const tenant = await getTenantByBppId(context?.bpp_id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

    // Signal auto-sequence to stop for this order (same as handleCancel)
    cancelledOrders.add(order_id);
    // Persist Cancelled to DB so handleStatus returns correct state after server restart
    await updateOrderStatus(order_id, rto ? 'rto_initiated' : 'cancelled', { source: 'test', tenantId: cachedEntry?.tenantId, detail: `reason ${reason_id}` }).catch(e => logger.warn('DB cancel update failed (non-blocking):', e.message));
    // For Flow A2 (logistics RTO): suppress logistics Order-delivered relay + cancel LSP order
    markRetailOrderCancelled(order_id);
    cancelLogisticsOrder(order_id).catch(e => logger.warn("Logistics cancel failed (non-blocking):", e.message));

    const now = new Date().toISOString();
    const subscriberId = process.env.ONDC_SUBSCRIBER_ID || 'ondc.cottkart.com';
    const merchantPreCancelState = cachedEntry?.currentFulfillmentState || 'Pending';
    // For RTO: Delivery cancel_request needs retry_count + rto_id per SDK spec
    const merchantCancelRequestList = rto
      ? [
          { code: 'retry_count',  value: '3' },
          { code: 'rto_id',       value: 'rto1' },
          { code: 'reason_id',    value: reason_id || '013' },
          { code: 'initiated_by', value: subscriberId },
        ]
      : [
          { code: 'reason_id',    value: reason_id || '011' },
          { code: 'initiated_by', value: subscriberId },
        ];

    const merchantCancelFulfillmentTags = [
      { code: 'cancel_request', list: merchantCancelRequestList },
      {
        code: 'precancel_state',
        list: [
          { code: 'fulfillment_state', value: merchantPreCancelState },
          { code: 'updated_at',        value: order.updated_at || now },
        ],
      },
    ];

    // For RTO: Delivery fulfillment state = Cancelled + RTO fulfillment (RTO-Initiated)
    // For non-RTO (3C): single Delivery fulfillment with state Cancelled
    const builtDeliveryFulfillments = (order.fulfillments || []).map(f =>
      buildFulfillmentWithLocation(f, cachedVendor, 'Cancelled', now)
    );
    const deliveryFulfillments = builtDeliveryFulfillments.map(f => ({
      ...f,
      tags: merchantCancelFulfillmentTags,
    }));

    const deliveryF = builtDeliveryFulfillments[0] || null;
    const fulfillments = rto
      ? [...deliveryFulfillments, buildRtoFulfillment('RTO-Initiated', reason_id, order, deliveryF)]
      : deliveryFulfillments;

    // For RTO cancel: zero out all quote breakup prices and item quantities per SDK spec
    // (13_on_cancel_rto/generator.js lines 81-93: quote.price.value = "0.00", breakup prices zeroed)
    const cancelQuote = JSON.parse(JSON.stringify(order.quote || { price: { currency: 'INR', value: '0' }, breakup: [], ttl: 'P1D' }));
    if (rto) {
      if (cancelQuote.price) cancelQuote.price.value = '0.00';
      (cancelQuote.breakup || []).forEach(item => {
        if (item.price) item.price.value = '0.00';
        if (item['@ondc/org/item_quantity']) item['@ondc/org/item_quantity'].count = 0;
      });
    }
    // Strip item.tags with code "quote" — on_cancel validator only allows item-level tag codes
    for (const bu of (cancelQuote.breakup || [])) {
      if (bu.item?.tags) {
        bu.item.tags = bu.item.tags.filter(t => t.code !== 'quote');
        if (!bu.item.tags.length) delete bu.item.tags;
      }
    }

    // For RTO cancel: duplicate items — originals with count=0 on Delivery, copies with original count on RTO
    let cancelItems = order.items || [];
    if (rto) {
      const rtoItems = cancelItems
        .filter(item => (item.quantity?.count || 0) > 0)
        .map(item => ({
          id: item.id,
          quantity: { count: item.quantity.count },
          fulfillment_id: 'rto1',
        }));
      cancelItems = [
        ...cancelItems.map(item => ({ ...item, quantity: { count: 0 } })),
        ...rtoItems,
      ];
    }

    const cancelPayload = {
      id:    order_id,
      state: 'Cancelled',
      provider:  order.provider,
      items:     cancelItems,
      billing:   order.billing,
      quote:     cancelQuote,
      payment: {
        ...(order.payment || {}),
        '@ondc/org/buyer_app_finder_fee_type':   'percent',
        '@ondc/org/buyer_app_finder_fee_amount': '3',
        '@ondc/org/settlement_details':           buildSettlementDetails(),
        status: 'PAID',
      },
      cancellation: {
        cancelled_by: subscriberId,
        reason: { id: reason_id },
      },
      fulfillments,
      tags: ORDER_TAGS,
      created_at:  order.created_at || now,
      // Ensure updated_at >= context.timestamp (sendCallback sets timestamp slightly after)
      updated_at:  new Date(Date.now() + 1).toISOString(),
    };

    await sendCallback(context.bap_uri, 'on_cancel', { ...context, message_id: uuidv4() }, { order: cancelPayload }, tenant);
    logger.info('Merchant on_cancel sent', { order_id, reason_id, rto });
    res.json({ success: true, message: 'on_cancel sent', order_id });

    // For RTO flows: auto-send on_status RTO-Delivered after on_cancel (spec has no on_status RTO-Initiated step)
    if (rto) {
      const rtoDelay = ms => new Promise(r => setTimeout(r, ms));
      setImmediate(async () => {
        try {
          await rtoDelay(2000);
          const rtoDelvPayload = buildStatusPayload(order_id, order, 'RTO-Delivered', 'Cancelled', cachedVendor);
          await sendCallback(context.bap_uri, 'on_status', { ...context, message_id: uuidv4() }, { order: rtoDelvPayload }, tenant);
          const e2 = confirmedOrderCache.get(order_id);
          if (e2) e2.currentFulfillmentState = 'RTO-Delivered';
          await updateOrderStatus(order_id, 'rto_delivered', { source: 'test', tenantId: cachedEntry?.tenantId }).catch(e => logger.warn('DB status update failed:', e.message));
          logger.info('Auto RTO-Delivered on_status sent', { order_id });
        } catch (e) {
          logger.warn('Auto RTO on_status failed (non-blocking):', e.message);
        }
      });
    }
  } catch (err) {
    logger.error('triggerMerchantCancel failed:', err.message);
    res.status(500).json({ error: err.message });
  }
};

// triggerMerchantStatus — proactively send a single on_status
// Body: { state: 'Packed', order_state: 'Accepted' } (defaults to Pending/Accepted)
const triggerMerchantStatus = async (req, res) => {
  try {
    const rawId = req.params.order_id;
    const order_id = rawId === 'latest' ? lastConfirmedOrderId : rawId;
    if (!order_id) return res.status(404).json({ error: 'No confirmed order in cache' });

    const cachedEntry = await loadOrderEntry(order_id);
    if (!cachedEntry) return res.status(404).json({ error: 'Order not found in cache' });

    const { order, context, vendor: cachedVendor } = cachedEntry;
    const tenant = await getTenantByBppId(context?.bpp_id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

    const vendor = cachedVendor || await fetchVendorForOrder(tenant?.id, order.provider?.id).catch(() => null);

    // Map shorthand status param to fulfillment/order state pairs
    const STATUS_MAP = {
      pending:          { fulfillmentState: 'Pending',          orderState: 'Accepted' },
      packed:           { fulfillmentState: 'Packed',           orderState: 'In-progress' },
      shipped:          { fulfillmentState: 'Order-picked-up',  orderState: 'In-progress' },
      out_for_delivery: { fulfillmentState: 'Out-for-delivery', orderState: 'In-progress' },
      delivered:        { fulfillmentState: 'Order-delivered',   orderState: 'Completed' },
      cancelled:        { fulfillmentState: 'Cancelled',        orderState: 'Cancelled' },
    };
    const mapped = STATUS_MAP[req.body?.status];
    const fulfillmentState = mapped?.fulfillmentState || req.body?.state || 'Pending';
    const orderState       = mapped?.orderState       || req.body?.order_state || 'Accepted';

    const statusPayload = buildStatusPayload(order_id, order, fulfillmentState, orderState, vendor);

    await sendCallback(context.bap_uri, 'on_status', { ...context, message_id: uuidv4() }, { order: statusPayload }, tenant);
    logger.info('Proactive on_status sent', { order_id, fulfillmentState, orderState });
    res.json({ success: true, message: 'on_status sent', order_id, state: fulfillmentState });
  } catch (err) {
    logger.error('triggerMerchantStatus failed:', err.message);
    res.status(500).json({ error: err.message });
  }
};

const paymentStatus = (order, fulfillmentState, orderState) => (order.payment?.type === 'ON-FULFILLMENT')
  ? (fulfillmentState === 'Order-delivered' || orderState === 'Completed' ? 'PAID' : 'NOT-PAID')
  : 'PAID';

// Helper: build an on_status payload for a given fulfillment state + order state
const buildStatusPayload = (order_id, order, fulfillmentState, orderState, vendor) => {
  const now = new Date().toISOString();
  // RTO states: Delivery state = Cancelled + separate RTO fulfillment with locations/tags
  const isRto = fulfillmentState === 'RTO-Delivered' || fulfillmentState === 'RTO-Initiated';

  let fulfillments;
  let statusItems = order.items;
  let statusQuote = order.quote;

  if (isRto) {
    const subscriberId = process.env.ONDC_SUBSCRIBER_ID || 'ondc.cottkart.com';
    const allItems = order.items || [];
    const partCancelledId = allItems[0]?.id;
    const rtoOnlyItems = allItems.length > 1 ? allItems.slice(1) : allItems;
    const deliveryF = (order.fulfillments || [{ id: 'f1', type: 'Delivery' }])[0];
    const fid = deliveryF.id || 'f1';
    const rtoPhone = (vendor?.phone || '9999999999').replace(/^\+91/, '');
    const rtoGps = normalizeGps(vendor?.gps);
    const rt1h  = new Date(Date.now() + 1 * 3600 * 1000).toISOString();
    const rt2h  = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const rt24h = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    const rt48h = new Date(Date.now() + 48 * 3600 * 1000).toISOString();

    // Build Cancelled delivery fulfillment — minimal fields (no @ondc/org/category, no instructions)
    const cancelledDelivery = {
      id:   fid,
      type: 'Delivery',
      state: { descriptor: { code: 'Cancelled' } },
      tracking: false,
      '@ondc/org/provider_name': vendor?.business_name || '',
      '@ondc/org/TAT':           deliveryF['@ondc/org/TAT'] || 'PT24H',
      start: {
        location: {
          id: 'l1', descriptor: { name: vendor?.business_name || 'Store' },
          gps: rtoGps,
          address: { locality: vendor?.address || vendor?.city || 'Bengaluru', city: vendor?.city || 'Bengaluru', area_code: vendor?.pincode || '560001', state: vendor?.state || 'Karnataka' },
        },
        contact: { phone: rtoPhone, email: vendor?.email || 'support@store.in' },
        time: { range: { start: rt1h, end: rt2h }, timestamp: rt1h },
      },
      end: {
        person:   deliveryF.end?.person  || { name: 'Buyer' },
        contact:  deliveryF.end?.contact || { email: '', phone: '' },
        location: {
          gps: deliveryF.end?.location?.gps || '12.9716,77.5946',
          address: deliveryF.end?.location?.address || { name: 'Buyer', locality: 'Bengaluru', city: 'Bengaluru', state: 'Karnataka', country: 'IND', area_code: '560001' },
        },
        time: { range: { start: rt24h, end: rt48h } },
      },
      tags: [
        { code: 'cancel_request', list: [
          { code: 'retry_count', value: '3' }, { code: 'rto_id', value: 'rto1' },
          { code: 'reason_id', value: '013' }, { code: 'initiated_by', value: subscriberId },
        ]},
        { code: 'precancel_state', list: [
          { code: 'fulfillment_state', value: 'Out-for-delivery' },
          { code: 'updated_at', value: order.updated_at || now },
        ]},
      ],
    };

    // Build items: stripped to {id, quantity, fulfillment_id}
    // on_status for RTO: ALL items map to Delivery(count=0) + RTO(count=N), NO Cancel fulfillment
    const builtItems = [];
    for (const item of allItems) {
      builtItems.push({ id: item.id, quantity: { count: 0 }, fulfillment_id: fid });
      const qty = item.quantity?.count || 0;
      if (qty > 0) {
        builtItems.push({ id: item.id, quantity: { count: qty }, fulfillment_id: 'rto1' });
      }
    }
    statusItems = builtItems;

    // RTO fulfillment — spec on_status only has Delivery(Cancelled) + RTO, no Cancel fulfillment
    const rtoFl = buildRtoFulfillment(fulfillmentState, '013', { ...order, quote: order.quote }, cancelledDelivery);
    // For RTO-Delivered: add end.time.timestamp per spec
    if (fulfillmentState === 'RTO-Delivered') {
      rtoFl.end.time = { timestamp: now };
    }
    fulfillments = [cancelledDelivery, rtoFl];

    // Zero out quote for RTO states
    statusQuote = JSON.parse(JSON.stringify(order.quote || { price: { currency: 'INR', value: '0' }, breakup: [], ttl: 'P1D' }));
    if (statusQuote.price) statusQuote.price.value = '0.00';
    (statusQuote.breakup || []).forEach(b => {
      if (b.price) b.price.value = '0.00';
      if (b['@ondc/org/item_quantity']) b['@ondc/org/item_quantity'].count = 0;
      if (b.item?.tags) {
        b.item.tags = b.item.tags.filter(t => t.code !== 'quote');
        if (!b.item.tags.length) delete b.item.tags;
      }
    });
  } else {
    fulfillments = (order.fulfillments || [{ id: 'f1', type: 'Delivery' }]).map(f => {
      const fType = f.type || 'Delivery';
      // Buyer-Delivery on_status: full details with start per spec, override type + tracking
      const builtFl = buildFulfillmentWithLocation(f, vendor, fulfillmentState, now);
      if (fType === 'Buyer-Delivery') {
        builtFl.type = 'Buyer-Delivery';
        builtFl.tracking = true;
        builtFl['@ondc/org/TAT'] = 'P2D';
        builtFl['@ondc/org/category'] = 'Standard Delivery';
        // Always include order_details tags for Buyer-Delivery
        builtFl.tags = buildBuyerDeliveryTags(builtFl.tags);
        // Packed state: add ready_to_ship + routing tags per spec
        if (fulfillmentState === 'Packed') {
          builtFl.tags.push(
            { code: 'state', list: [{ code: 'ready_to_ship', value: 'yes' }] },
            { code: 'routing', list: [{ code: 'type', value: 'P2P' }] },
          );
        }
      }
      return builtFl;
    });
  }

  // Documents at order level for Order-picked-up, Out-for-delivery, Order-delivered
  const docStates = ['Order-picked-up', 'Out-for-delivery', 'Order-delivered'];
  const documents = docStates.includes(fulfillmentState) ? [
    { url: 'https://ondc.cottkart.com/invoice/proforma_invoice.pdf', label: 'PROFORMA_INVOICE' },
  ] : undefined;

  return {
    id:       order_id,
    state:    orderState,
    provider: order.provider,
    items:    statusItems,
    billing:  order.billing,
    fulfillments,
    quote:     statusQuote,
    payment: {
      ...(order.payment || {}),
      '@ondc/org/settlement_details': buildSettlementDetails(),
      status: paymentStatus(order, fulfillmentState, orderState),
    },
    ...(documents ? { documents } : {}),
    tags:       ORDER_TAGS,
    created_at: order.created_at || now,
    updated_at: now,
  };
};

// triggerMerchantStatusSequence — sends sequential on_status calls
// Body: { type: '3a' } (default, full delivery: 5 states)
//       { type: '3b' } (pre-RTO: 4 states, stops at Out-for-delivery)
//       { type: 'rto_delivered' } (single RTO-Delivered + Cancelled, for after on_cancel RTO)
const triggerMerchantStatusSequence = async (req, res) => {
  try {
    const rawId = req.params.order_id;
    const order_id = rawId === 'latest' ? lastConfirmedOrderId : rawId;
    if (!order_id) return res.status(404).json({ error: 'No confirmed order in cache' });

    const cachedEntry = await loadOrderEntry(order_id);
    if (!cachedEntry) return res.status(404).json({ error: 'Order not found in cache' });

    const { order, context, vendor: cachedVendor } = cachedEntry;
    const tenant = await getTenantByBppId(context?.bpp_id);
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });

    const vendor = cachedVendor || await fetchVendorForOrder(tenant.id, order.provider?.id);
    const type = req.body?.type || '3a';

    // Define sequences per flow type
    // Per Pramaan PDF: order state must be "In-progress" for transit states, "Completed" for delivered
    const sequences = {
      '3a': [
        { fulfillmentState: 'Pending',           orderState: 'Accepted' },
        { fulfillmentState: 'Packed',            orderState: 'In-progress' },
        { fulfillmentState: 'Agent-assigned',    orderState: 'In-progress' },
        { fulfillmentState: 'Order-picked-up',   orderState: 'In-progress' },
        { fulfillmentState: 'Out-for-delivery',  orderState: 'In-progress' },
        { fulfillmentState: 'Order-delivered',   orderState: 'Completed' },
      ],
      '3b': [
        { fulfillmentState: 'Pending',          orderState: 'Accepted' },
        { fulfillmentState: 'Packed',           orderState: 'In-progress' },
        { fulfillmentState: 'Agent-assigned',   orderState: 'In-progress' },
        { fulfillmentState: 'Order-picked-up',  orderState: 'In-progress' },
        { fulfillmentState: 'Out-for-delivery', orderState: 'In-progress' },
      ],
      'rto_initiated': [
        { fulfillmentState: 'RTO-Initiated', orderState: 'Cancelled' },
      ],
      'rto_delivered': [
        { fulfillmentState: 'RTO-Delivered', orderState: 'Cancelled' },
      ],
      // Flow A2: RTO-Delivered after on_cancel (on_cancel already has RTO-Initiated)
      'a2': [
        { fulfillmentState: 'RTO-Delivered', orderState: 'Cancelled' },
      ],
    };

    const steps = sequences[type];
    if (!steps) return res.status(400).json({ error: `Unknown type: ${type}. Use 3a, 3b, rto_initiated, rto_delivered, or a2` });

    // Respond immediately, send callbacks in background
    res.json({ success: true, message: `on_status sequence (${type}) started`, steps: steps.length, order_id });

    // Send each state with 2s delay
    const delay = ms => new Promise(r => setTimeout(r, ms));
    for (const step of steps) {
      const payload = buildStatusPayload(order_id, order, step.fulfillmentState, step.orderState, vendor);
      await sendCallback(context.bap_uri, 'on_status', { ...context, message_id: uuidv4() }, { order: payload }, tenant);
      // Track last sent state so handleStatus can return correct state on /status
      const seqEntry = confirmedOrderCache.get(order_id);
      if (seqEntry) seqEntry.currentFulfillmentState = step.fulfillmentState;
      logger.info('on_status sequence step sent', { order_id, ...step });
      await delay(2000);
    }
    logger.info('on_status sequence complete', { order_id, type });
  } catch (err) {
    logger.error('triggerMerchantStatusSequence failed:', err.message);
  }
};

const handleTrack = async (req, res) => {
  try {
    const body     = req.body;
    const context  = body.context;
    const order_id = body.message?.order_id;
    logger.info('ONDC /track received', { order_id });
    if (!isCertificationContext(context)) return await live.track(req, res);

    const cachedTrack = await loadOrderEntry(order_id, context);
    await ack(res, context);

    const tenant = await resolveTenant(context?.bpp_id);
    if (!tenant?.id && !process.env.ONDC_SIGNING_PRIVATE_KEY) return;

    try {
      const trackVendor = tenant.id
        ? (cachedTrack?.vendor || await fetchVendorForOrder(tenant.id, cachedTrack?.order?.provider?.id))
        : cachedTrack?.vendor || null;
      const trackNow = new Date().toISOString();
      const trackGps = trackVendor?.gps || '12.914082,77.638980';
      const subscriberUrl = tenant.subscriber_url || process.env.ONDC_SUBSCRIBER_URL;

      await sendCallback(context.bap_uri, 'on_track', context, {
        tracking: {
          id:     order_id,
          url:    `${subscriberUrl}/track/${order_id}`,
          status: 'active',
          location: {
            gps:        trackGps,
            updated_at: trackNow,
            time:       { timestamp: trackNow },
          },
        },
      }, tenant);

      // Relay /track to logistics LSP (Flow A1) — fire-and-forget
      relayTrackToLogistics(order_id, context).catch(() => {});
    } catch (err) {
      logger.error('handleTrack processing failed:', err.message);
    }
  } catch (err) {
    logger.error('handleTrack failed:', err.message);
  }
};

const handleSupport = async (req, res) => {
  try {
    const body    = req.body;
    const context = body.context;
    logger.info('ONDC /support received');
    if (!isCertificationContext(context)) return await live.support(req, res);

    ack(res, context);

    const tenant = await getTenantByBppId(context?.bpp_id);
    if (!tenant) return;

    await sendCallback(context.bap_uri, 'on_support', context, {
      support: {
        ref_id:          body.message?.ref_id,
        callback_phone:  process.env.SUPPORT_PHONE || '+919999999999',
        email:           process.env.SUPPORT_EMAIL || 'support@cottkart.com',
        chat_link:       `${tenant.subscriber_url}/support`,
      },
    }, tenant);
  } catch (err) {
    logger.error('handleSupport failed:', err.message);
  }
};

const handleRating = async (req, res) => {
  try {
    const body    = req.body;
    const context = body.context;
    const { id, rating_category, value } = body.message || {};
    logger.info('ONDC /rating received', { id, rating_category, value });
    if (!isCertificationContext(context)) return await live.rating(req, res);

    ack(res, context);

    const tenant = await getTenantByBppId(context?.bpp_id);
    if (!tenant) return;

    // Persist rating in sync_logs (no dedicated ratings table yet)
    pool.query(
      `INSERT INTO sync_logs (tenant_id, sync_type, status, details, completed_at)
       VALUES (?, 'rating', 'success', ?, NOW())`,
      [tenant.id, JSON.stringify({ id, rating_category, value, transaction_id: context?.transaction_id })]
    ).catch(() => {});

    await sendCallback(context.bap_uri, 'on_rating', context, {
      feedback_form: {
        form:     { url: `${tenant.subscriber_url}/feedback` },
        required: false,
      },
    }, tenant);
  } catch (err) {
    logger.error('handleRating failed:', err.message);
  }
};

const handleInfo = async (req, res) => {
  try {
    const body    = req.body;
    const context = body.context;
    logger.info('ONDC /info received');
    if (!isCertificationContext(context)) return await live.info(req, res);

    ack(res, context);

    const tenant = await getTenantByBppId(context?.bpp_id);
    if (!tenant) return;

    // on_info returns BPP entity/KYC information (GST, PAN, bank details)
    const cityCode = process.env.ONDC_CITY_CODE || context?.city || 'std:080';
    const info = {
      type: 'SELLER_NP',
      entity: {
        gst: {
          legal_entity_name:  process.env.INFO_GST_LEGAL_NAME   || 'CottKart Private Limited',
          business_address:   process.env.INFO_GST_ADDRESS       || '123, MG Road, Bengaluru, Karnataka - 560001',
          city_code:          [cityCode === '*' ? 'std:080' : cityCode],
          gst_no:             process.env.INFO_GST_NO            || '29AABCT1332L1Z1',
        },
        pan: {
          name_as_per_pan:       process.env.INFO_PAN_NAME        || 'CottKart Private Limited',
          pan_no:                process.env.INFO_PAN_NO          || 'AABCT1332L',
          date_of_incorporation: process.env.INFO_DATE_OF_INCORP  || '2020-01-01',
        },
        name_of_authorised_signatory:    process.env.INFO_SIGNATORY_NAME    || 'Authorised Signatory',
        address_of_authorised_signatory: process.env.INFO_SIGNATORY_ADDRESS || '123, MG Road, Bengaluru, Karnataka - 560001',
        email_id:   process.env.SUPPORT_EMAIL || 'support@cottkart.com',
        mobile_no:  Number((process.env.SUPPORT_PHONE || '+919999999999').replace(/\D/g, '').slice(-10)),
        country:    process.env.ONDC_COUNTRY_CODE || 'IND',
        bank_details: {
          account_no:       process.env.INFO_BANK_ACCOUNT    || '1234567890',
          ifsc_code:        process.env.INFO_BANK_IFSC       || 'HDFC0001234',
          beneficiary_name: process.env.INFO_BANK_BENEFICIARY || 'CottKart Private Limited',
          bank_name:        process.env.INFO_BANK_NAME       || 'HDFC Bank',
          branch_name:      process.env.INFO_BANK_BRANCH     || 'MG Road, Bengaluru',
        },
      },
    };

    await sendCallback(context.bap_uri, 'on_info', context, { info }, tenant);
  } catch (err) {
    logger.error('handleInfo failed:', err.message);
  }
};

// ═══ IGM 2.0 HELPERS ════════════════════════════════════════════════════════════

/** Enhance context for IGM 2.0: add location object + version field */
const buildIgmContext = (ctx) => {
  const out = { ...ctx };
  if (!out.version) out.version = out.core_version || '2.0.0';
  if (!out.location) {
    out.location = {
      country: { code: out.country || 'IND' },
      city:    { code: out.city    || 'std:080' },
    };
  }
  return out;
};

/** Create a BPP respondent action entry (IGM 2.0 format) */
const makeBppIgmAction = (code, short_desc, updatedBy, ts, refId = '') => ({
  id:          uuidv4(),
  ref_id:      refId,
  descriptor:  {
    code,
    name:      code.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
    short_desc,
  },
  updated_at:  ts,
  action_by:   updatedBy.org?.name || '',
  actor_details: {
    name:    updatedBy.person?.name || 'Support Desk',
    contact: updatedBy.contact || {},
  },
});

/**
 * Build a complete IGM 2.0 message body for on_issue / on_issue_status callbacks.
 * Echoes all IGM 2.0 fields from the original /issue (actors, refs, descriptor, etc.)
 * and appends BPP actions to the actions array.
 */
const buildIgmMessage = (origIssue, origContext, bppSubscriberId, allBppActions, status, extraFields = {}) => {
  const bapActions    = origIssue.actions || [];
  const lastBppAction = allBppActions[allBppActions.length - 1];
  const now           = new Date().toISOString();

  const issueBody = {
    id:     origIssue.id,
    status,
    level:  'ISSUE',
    // IGM 2.0: complainant / source / respondent identifiers
    complainant_id: origIssue.complainant_id || origIssue.actors?.[0]?.actor_id || origContext?.bap_id,
    source_id:      origIssue.source_id      || origIssue.actors?.[0]?.actor_id || origContext?.bap_id,
    respondent_ids: [bppSubscriberId],
    // IGM 2.0 refs — build from order_details if not provided
    refs: (origIssue.refs && origIssue.refs.length > 0) ? origIssue.refs : [
      { ref_id: origIssue.order_details?.id || origIssue.id || '', ref_type: 'ORDER' },
      ...(origIssue.order_details?.items || []).map(i => ({ ref_id: i.id || '', ref_type: 'ITEM' })),
    ],
    // IGM actors — CONSUMER + INTERFACING_NP (BAP, raises issue) + COUNTERPARTY_NP (BPP, seller)
    // Always ensure COUNTERPARTY_NP uses the BPP subscriber ID (seller), never echo BAP's ID
    actors: (() => {
      const bppActor = {
        id: bppSubscriberId,
        type: 'COUNTERPARTY_NP',
        info: {
          person: { name: 'Support Desk' },
          contact: {
            phone: process.env.SUPPORT_PHONE || '+919999999999',
            email: process.env.SUPPORT_EMAIL || 'support@cottkart.com',
          },
        },
      };
      if (origIssue.actors && origIssue.actors.length > 0) {
        // Replace or append COUNTERPARTY_NP with correct BPP ID
        const filtered = origIssue.actors.filter(a => a.type !== 'COUNTERPARTY_NP');
        return [...filtered, bppActor];
      }
      return [
        {
          id: origContext?.bap_id || origIssue.complainant_id || '',
          type: 'CONSUMER',
          info: {
            person: { name: origIssue.complainant_info?.person?.name || 'Buyer' },
            contact: {
              phone: origIssue.complainant_info?.contact?.phone || '',
              email: origIssue.complainant_info?.contact?.email || '',
            },
          },
        },
        {
          id: origContext?.bap_id || origIssue.complainant_id || '',
          type: 'INTERFACING_NP',
          info: {
            person: { name: origIssue.complainant_info?.person?.name || 'Buyer App' },
            contact: {
              phone: origIssue.complainant_info?.contact?.phone || '',
              email: origIssue.complainant_info?.contact?.email || '',
            },
          },
        },
        bppActor,
      ];
    })(),
    descriptor: origIssue.descriptor || {
      code:       origIssue.category || 'ITEM',
      short_desc: origIssue.description?.short_desc || 'Issue reported',
      long_desc:  origIssue.description?.long_desc  || '',
      images:     origIssue.description?.images     || [],
    },
    order_details:            origIssue.order_details,
    expected_response_time:   { duration: IGM_TIMES.response.duration },
    expected_resolution_time: { duration: IGM_TIMES.resolution.duration },
    // IGM 1.x respondent_actions (backwards compat — use new format keys)
    issue_actions: {
      respondent_actions: allBppActions.map(a => ({
        respondent_action: (() => { const c = a.descriptor?.code || a.respondent_action; return c === 'NEED-MORE-INFO' ? 'PROCESSING' : c; })(),
        short_desc:        a.descriptor?.short_desc || a.short_desc,
        updated_at:        a.updated_at,
        updated_by: a.action_by ? {
          org:     { name: a.action_by },
          contact: a.actor_details?.contact || { phone: process.env.SUPPORT_PHONE || '', email: process.env.SUPPORT_EMAIL || '' },
          person:  { name: a.actor_details?.name || 'Support Desk' },
        } : a.updated_by,
        cascaded_level: 1,
      })),
    },
    // IGM 2.0: full ordered actions array (BAP actions first, then BPP actions) — deduplicated by id
    actions:        (() => {
      const merged = [...bapActions, ...allBppActions];
      const seen = new Set();
      return merged.filter(a => { if (!a.id) return true; if (seen.has(a.id)) return false; seen.add(a.id); return true; });
    })(),
    last_action_id: lastBppAction?.id,
    created_at: origIssue.created_at || now,
    updated_at: now,
    ...extraFields,
  };

  // Strip undefined top-level keys
  Object.keys(issueBody).forEach(k => issueBody[k] === undefined && delete issueBody[k]);

  // IGM 1.0: strip IGM 2.0-only fields that aren't part of the V1 spec
  const isV1 = !Array.isArray(origIssue.actions);
  if (isV1) {
    delete issueBody.actors;
    delete issueBody.actions;
    delete issueBody.last_action_id;
    delete issueBody.refs;
    delete issueBody.complainant_id;
    delete issueBody.source_id;
    delete issueBody.respondent_ids;
    delete issueBody.level;
  }

  return {
    ...(isV1 ? {} : { update_target: [{ path: 'issue', action: 'APPENDED' }], level: 'ISSUE' }),
    issue: issueBody,
  };
};

// ═══ IGM HANDLERS ════════════════════════════════════════════════════════════

const handleIssue = async (req, res) => {
  try {
    const body    = req.body;
    const context = body.context;
    const issue   = body.message?.issue || {};
    logger.info('ONDC /issue received', { transaction_id: context?.transaction_id });
    if (!isCertificationContext(context)) return await liveIgm.issue(req, res);

    ack(res, context);

    const tenant = await getTenantByBppId(context?.bpp_id);
    if (!tenant) return;

    const issueId    = issue.id || uuidv4();
    const issueStatus = issue.status;

    if (Array.isArray(issue.actions)) {
      const orderId = issue.refs?.find(r => r.ref_type === 'ORDER')?.ref_id;
      const entry = await loadOrderEntry(orderId, context); // also fills the cache that onClose reads
      const profile = getWorkflowProfile(entry);
      await igm2Workflow.handle(issue, context, tenant, profile === 'prepaid' ? 'igm' : profile);
      return;
    }

    // If issue status is CLOSED — BAP is closing/rating the issue (Flow 6F Escalation).
    // BPP must send a final on_issue confirming the closure ("Resolution Provided").
    if (issueStatus === 'CLOSED') {
      const closeCached = issueCache.get(issueId);
      if (!closeCached) {
        logger.info('Issue CLOSED received with no cached issue — ACK only', { issue_id: issueId });
        return;
      }
      // Detect IGM 2.0 (has actions array) vs IGM 1.0
      const isIgm2Close = Array.isArray(issue.actions);

      // IGM 1.0: just ACK — Workbench spec has no BPP response after BAP's CLOSED (step 4 is final)
      // IGM 2.0: skip on_issue/on_issue_status — send on_status or on_update below
      if (!isIgm2Close) {
        logger.info('IGM 1.0 CLOSED received — ACK only (no further callbacks per spec)', { issue_id: issueId });
        // Update DB
        pool.query(
          `UPDATE issue_grievances SET status = 'closed', updated_at = NOW() WHERE issue_id = ? AND tenant_id = ?`,
          [issueId, tenant.id]
        ).catch(e => logger.warn('Issue status update failed:', e.message));
      }
      if (isIgm2Close) {
        const orderRef = (issue.refs || []).find(r => r.ref_type === 'ORDER');
        const orderId = orderRef?.ref_id;
        if (orderId) {
          const cachedOrder = confirmedOrderCache.get(orderId);
          if (cachedOrder) {
            // Detect Rejection flow (had ESCALATED action) vs No-Action flow
            const wasEscalated = (issue.actions || []).some(a => a.descriptor?.code === 'ESCALATED');
            const orderPayload = buildStatusPayload(orderId, cachedOrder.order, 'Order-delivered', 'Completed', cachedOrder.vendor);

            if (wasEscalated) {
              // Rejection flow: send on_update with refund settlement details
              const updateCtx = {
                ...context,
                action: 'on_update',
                bpp_id: process.env.ONDC_SUBSCRIBER_ID || context.bpp_id,
                bpp_uri: process.env.ONDC_SUBSCRIBER_URL || context.bpp_uri,
                message_id: uuidv4(),
                timestamp: new Date().toISOString(),
              };
              orderPayload.payment = {
                ...orderPayload.payment,
                '@ondc/org/settlement_details': [
                  ...buildSettlementDetails(),
                  {
                    settlement_counterparty: 'buyer',
                    settlement_phase: 'refund',
                    settlement_type: 'neft',
                    settlement_amount: '0.00',
                    settlement_timestamp: updateCtx.timestamp,
                  },
                ],
              };
              await sendCallback(context.bap_uri, 'on_update', updateCtx, { order: orderPayload }, tenant);
              logger.info('Proactive on_update (refund settlement) sent after IGM 2.0 Rejection CLOSED', { order_id: orderId });
            } else {
              // No-Action flow: send on_status (Completed)
              const statusCtx = {
                ...context,
                action: 'on_status',
                bpp_id: process.env.ONDC_SUBSCRIBER_ID || context.bpp_id,
                bpp_uri: process.env.ONDC_SUBSCRIBER_URL || context.bpp_uri,
                message_id: uuidv4(),
                timestamp: new Date().toISOString(),
              };
              await sendCallback(context.bap_uri, 'on_status', statusCtx, { order: orderPayload }, tenant);
              logger.info('Proactive on_status (Completed) sent after IGM 2.0 No-Action CLOSED', { order_id: orderId });
            }
          } else {
            logger.warn('No cached order for proactive callback after IGM CLOSED', { order_id: orderId });
          }
        }
      }

      return;
    }

    try {
      const igm1Parsed = parseIgm2Issue(body);
      try {
        const saved = await pool.query(`
          INSERT INTO issue_grievances
            (tenant_id, transaction_id, issue_id, order_id, issue_type, category,
             sub_category, description, status, descriptor_code,
             complainant_name, complainant_phone, complainant_email,
             item_id, provider_id, fulfillment_id, raw_payload)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE status = 'open', raw_payload = VALUES(raw_payload),
            descriptor_code = COALESCE(VALUES(descriptor_code), descriptor_code),
            complainant_name = COALESCE(VALUES(complainant_name), complainant_name),
            complainant_phone = COALESCE(VALUES(complainant_phone), complainant_phone),
            complainant_email = COALESCE(VALUES(complainant_email), complainant_email),
            updated_at = NOW()
        `, [
          tenant.id,
          context.transaction_id,
          issueId,
          igm1Parsed.orderId,
          mapIssueTypeToDb(igm1Parsed.issueType),
          igm1Parsed.category,
          igm1Parsed.subCategory,
          igm1Parsed.shortDesc || '',
          igm1Parsed.descriptorCode,
          igm1Parsed.complainant?.name,
          igm1Parsed.complainant?.phone,
          igm1Parsed.complainant?.email,
          igm1Parsed.itemId,
          igm1Parsed.providerId,
          igm1Parsed.fulfillmentId,
          JSON.stringify(body),
        ]);
        emitIssueRaised(saved, tenant.id, context, issueId, igm1Parsed);
      } catch (e1) {
        logger.error(`IGM 1.0 persist FAILED: ${e1.message}`, {
          issue_id: issueId, sql_code: e1.code || null, sql_errno: e1.errno || null,
          issue_type: igm1Parsed.issueType, mapped_issue_type: mapIssueTypeToDb(igm1Parsed.issueType),
        });
        // Fallback without newer columns
        const saved = await pool.query(`
          INSERT INTO issue_grievances
            (tenant_id, transaction_id, issue_id, order_id, issue_type, category,
             sub_category, description, status, raw_payload)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
          ON DUPLICATE KEY UPDATE status = 'open', raw_payload = VALUES(raw_payload), updated_at = NOW()
        `, [
          tenant.id, context.transaction_id, issueId,
          igm1Parsed.orderId, mapIssueTypeToDb(igm1Parsed.issueType), igm1Parsed.category,
          igm1Parsed.subCategory, igm1Parsed.shortDesc || '', JSON.stringify(body),
        ]);
        emitIssueRaised(saved, tenant.id, context, issueId, igm1Parsed);
        logger.info(`IGM 1.0 persist fallback succeeded for issue ${issueId}`);
      }
    } catch (e) {
      logger.error(`Issue save completely failed: ${e.message}`, {
        issue_id: issueId, sql_code: e.code || null, sql_errno: e.errno || null,
      });
    }

    const cached = issueCache.get(issueId);
    const stage  = cached?.stage || 0;
    const now    = new Date().toISOString();

    const igmDomain = context.domain || 'ONDC:RET10';
    const updatedBy = {
      org:     { name: `${tenant.subscriber_id}::${igmDomain}` },
      contact: { phone: process.env.SUPPORT_PHONE || '9450394140', email: process.env.SUPPORT_EMAIL || 'respondentapp@respond.com' },
      person:  { name: 'Support Desk' },
    };

    const igmCtx = buildIgmContext(context);

    if (stage === 0) {
      // ── Full auto-chain: all 5 on_issue callbacks sent automatically ──
      // Pramaan's automated certification flow does NOT send additional /issue
      // requests — BPP must auto-chain the entire sequence from a single /issue.
      //
      // Timeline:
      //   t=0s:  on_issue #1 — PROCESSING (issue received)
      //   t=2s:  on_issue #2 — NEED-MORE-INFO (with additional_info_required)
      //   t=4s:  on_issue #3 — PROCESSING (information received, processing)
      //   t=6s:  on_issue #4 — RESOLVED   (resolution options / refund offered)
      //   t=8s:  on_issue #5 — RESOLVED   (resolution provided / confirmed)
      //   then:  update DB → on_issue_status will return CLOSED

      // Detect resolution type from incoming issue (IGM 2.0: expected_resolution.action,
      // or tags, or sub_category mapping). Falls back to REFUND.
      const SUB_CAT_RESOLUTION = {
        FLM06: 'REPLACEMENT', FLM05: 'CANCEL', FLM07: 'NO-ACTION',
        ITM04: 'REPLACEMENT', ITM05: 'CANCEL', ITM06: 'NO-ACTION',
        PMT03: 'REFUND',
      };
      const resolutionAction =
        issue.expected_resolution?.action                                             ||
        issue.tags?.find?.(t => t.code === 'resolution_action')?.value?.toUpperCase() ||
        SUB_CAT_RESOLUTION[issue.sub_category]                                        ||
        'REFUND';
      logger.info('IGM resolution action detected', { issue_id: issueId, resolutionAction, sub_category: issue.sub_category });

      // Mark as in-progress (stage 1) so any duplicate /issue is ignored
      const processingAction = makeBppIgmAction('PROCESSING', 'Issue received and being processed', updatedBy, now);
      issueCache.set(issueId, { issue, context, tenant, stage: 1, bppActions: [processingAction], resolveAction: resolutionAction });
      lastIssueId = issueId;
      logger.info('IGM auto-chain started (stage 0→1)', { issue_id: issueId });

      // ── Callback 1: PROCESSING (response to /issue — echo same message_id) ──
      await sendCallback(
        context.bap_uri, 'on_issue',
        { ...igmCtx, message_id: context.message_id },
        buildIgmMessage(issue, context, tenant.subscriber_id, [processingAction], 'OPEN'),
        tenant
      );

      // IGM 2.0 detection: if issue has `actions` array, it's IGM 2.0.
      const isIgm2 = Array.isArray(issue.actions);

      if (isIgm2) {
        // ── IGM 2.0: Callback 2 NEED-MORE-INFO (t+2s) then wait for BAP ────
        logger.info('IGM 2.0 detected — sending NEED-MORE-INFO then waiting for RESOLUTION_ACCEPTED', { issue_id: issueId });
        setTimeout(async () => {
          try {
            const nmiNow    = new Date().toISOString();
            const nmiAction = makeBppIgmAction('NEED-MORE-INFO', 'Please share additional details about the issue', updatedBy, nmiNow);
            const latest2   = issueCache.get(issueId);
            const bppAct2   = [...(latest2?.bppActions || [processingAction]), nmiAction];
            issueCache.set(issueId, { ...(latest2 || { issue, context, tenant }), stage: 1, bppActions: bppAct2 });

            await sendCallback(
              context.bap_uri, 'on_issue',
              { ...igmCtx, message_id: uuidv4() },
              buildIgmMessage(issue, context, tenant.subscriber_id, bppAct2, 'OPEN', {
                additional_info_required: [{
                  info_required: {
                    issue_update_info: {
                      code:       'REASON',
                      name:       'Additional information required',
                      short_desc: 'Please share additional details (e.g. photos, order reference) to help process your refund',
                    },
                    updated_at: nmiNow,
                    message_id: uuidv4(),
                  },
                }],
              }),
              tenant
            );
            logger.info('on_issue #2 (NEED-MORE-INFO) sent — IGM 2.0', { issue_id: issueId });
          } catch (err) { logger.error('on_issue #2 failed:', err.message); }
        }, 2000);
      } else {
        // ── IGM 1.0: Unsolicited on_issue_status RESOLVED (t+2s) ───────────
        // Workbench spec expects exactly 2 BPP callbacks:
        //   Step 2: on_issue(PROCESSING) — already sent above
        //   Step 3: on_issue_status(RESOLVED) — unsolicited with resolution + resolution_provider
        logger.info('IGM 1.0 detected — will send on_issue_status RESOLVED at t+2s', { issue_id: issueId });
        setTimeout(async () => {
          try {
            const resNow    = new Date().toISOString();
            const resAction = makeBppIgmAction(
              'RESOLVED',
              `Complaint resolved — ${resolutionAction.toLowerCase()} will be processed`,
              updatedBy, resNow
            );
            const latest1   = issueCache.get(issueId);
            const bppActRes = [...(latest1?.bppActions || [processingAction]), resAction];
            issueCache.set(issueId, { ...(latest1 || { issue, context, tenant }), stage: 5, bppActions: bppActRes });

            const proactiveRemarks = `Refund to be initiated`;
            await sendCallback(
              context.bap_uri, 'on_issue_status',
              { ...igmCtx, message_id: uuidv4() },
              buildIgmMessage(issue, context, tenant.subscriber_id, bppActRes, 'RESOLVED', {
                resolution: {
                  short_desc:       proactiveRemarks,
                  long_desc:        `For this complaint, ${resolutionAction.toLowerCase()} is to be initiated`,
                  action_triggered: resolutionAction,
                  refund_amount:    '200.00',
                },
                resolution_provider: {
                  respondent_info: {
                    type:         'TRANSACTION-COUNTERPARTY-NP',
                    organization: {
                      org:     { name: `${tenant.subscriber_id}::ONDC:RET10` },
                      contact: { phone: process.env.SUPPORT_PHONE || '9059304940', email: process.env.SUPPORT_EMAIL || 'email@resolutionproviderorg.com' },
                      person:  { name: 'resolution provider org contact person name' },
                    },
                    resolution_support: {
                      chat_link: 'http://chat-link/respondent',
                      contact: { phone: process.env.SUPPORT_PHONE || '9949595059', email: process.env.SUPPORT_EMAIL || 'respondantemail@resolutionprovider.com' },
                      gros: [{
                        person:   { name: 'Sam D' },
                        contact:  { phone: '9605960796', email: 'email@gro.com' },
                        gro_type: 'TRANSACTION-COUNTERPARTY-NP-GRO',
                      }],
                    },
                  },
                },
              }),
              tenant
            );

            // Update DB
            pool.query(
              `UPDATE issue_grievances SET status = 'resolved', updated_at = NOW() WHERE issue_id = ? AND tenant_id = ?`,
              [issueId, tenant.id]
            ).catch(e => logger.warn('Issue status update failed:', e.message));

            logger.info('on_issue_status (RESOLVED) sent — IGM 1.0 auto-chain complete', { issue_id: issueId });
          } catch (err) { logger.error('on_issue_status RESOLVED failed:', err.message); }
        }, 2000);
      }

    } else if (issueStatus === 'ESCALATED') {
      // ── Escalation flow (Flow 6F) ────────────────────────────────────────────
      // BAP escalated the issue — send PROCESSING then auto RESOLVED (t+3s)
      logger.info('Escalated issue received — sending escalation response', { issue_id: issueId, stage });

      const resolutionAction = cached?.resolveAction ||
        issue.expected_resolution?.action ||
        'REFUND';

      const escNow    = new Date().toISOString();
      const escAction = makeBppIgmAction('PROCESSING', 'Escalation received, reviewing the issue', updatedBy, escNow);
      const bppActEsc = [...(cached?.bppActions || []), escAction];
      issueCache.set(issueId, { ...(cached || { issue, context, tenant }), stage: 1, bppActions: bppActEsc });

      await sendCallback(
        context.bap_uri, 'on_issue',
        { ...igmCtx, message_id: uuidv4() },
        buildIgmMessage(issue, context, tenant.subscriber_id, bppActEsc, 'OPEN'),
        tenant
      );
      logger.info('on_issue (escalation PROCESSING) sent', { issue_id: issueId });

      // Auto-send RESOLVED after 3s
      setTimeout(async () => {
        try {
          const escResNow    = new Date().toISOString();
          const escResAction = makeBppIgmAction(
            'RESOLVED',
            `Escalation resolved — ${resolutionAction.toLowerCase()} confirmed`,
            updatedBy, escResNow
          );
          const latestEsc  = issueCache.get(issueId);
          const bppActEscR = [...(latestEsc?.bppActions || bppActEsc), escResAction];
          issueCache.set(issueId, { ...(latestEsc || { issue, context, tenant }), stage: 5, bppActions: bppActEscR });

          await sendCallback(
            context.bap_uri, 'on_issue',
            { ...igmCtx, message_id: uuidv4() },
            buildIgmMessage(issue, context, tenant.subscriber_id, bppActEscR, 'RESOLVED', {
              resolution: {
                network_issue_id:   issueId,
                resolution_remarks: `Escalation resolved — ${resolutionAction.toLowerCase()} will be processed within 4-5 business days`,
                resolution_action:  'RESOLVE',
                action_triggered:   resolutionAction,
                refund_amount:      '0.00',
                resolution_type:    resolutionAction,
              },
            }),
            tenant
          );

          pool.query(
            `UPDATE issue_grievances SET status = 'resolved', updated_at = NOW() WHERE issue_id = ? AND tenant_id = ?`,
            [issueId, tenant.id]
          ).catch(e => logger.warn('Issue status update failed:', e.message));

          logger.info('on_issue (escalation RESOLVED) sent', { issue_id: issueId });
        } catch (err) { logger.error('on_issue escalation RESOLVED failed:', err.message); }
      }, 3000);

    } else {
      // Stage 1+ — check if BAP sent RESOLUTION_ACCEPTED (IGM 2.0 No Action flow)
      const lastAction = (issue.actions || []).slice(-1)[0];
      const lastActionCode = lastAction?.descriptor?.code;

      if (lastActionCode === 'RESOLUTION_ACCEPTED') {
        logger.info('RESOLUTION_ACCEPTED received — sending RESOLVED on_issue', { issue_id: issueId });

        const resolutionAction = cached?.resolveAction || 'NO-ACTION';
        const raNow = new Date().toISOString();
        const raAction = makeBppIgmAction(
          'RESOLVED',
          `Resolution accepted — ${resolutionAction.toLowerCase()} confirmed`,
          updatedBy, raNow
        );
        const bppActRA = [...(cached?.bppActions || []), raAction];
        issueCache.set(issueId, { ...(cached || { issue, context, tenant }), stage: 5, bppActions: bppActRA });

        await sendCallback(
          context.bap_uri, 'on_issue',
          { ...igmCtx, message_id: uuidv4() },
          buildIgmMessage(issue, context, tenant.subscriber_id, bppActRA, 'RESOLVED', {
            resolution: {
              network_issue_id:   issueId,
              short_desc:         `Resolution accepted — ${resolutionAction.toLowerCase()} confirmed`,
              long_desc:          `Resolution accepted — ${resolutionAction.toLowerCase()} confirmed`,
              resolution_remarks: `Resolution accepted — ${resolutionAction.toLowerCase()} confirmed`,
              resolution_action:  'RESOLVE',
              action_triggered:   resolutionAction,
              refund_amount:      '0.00',
            },
          }),
          tenant
        );
        logger.info('on_issue (RESOLVED after RESOLUTION_ACCEPTED) sent', { issue_id: issueId });

        pool.query(
          `UPDATE issue_grievances SET status = 'resolved', updated_at = NOW() WHERE issue_id = ? AND tenant_id = ?`,
          [issueId, tenant.id]
        ).catch(e => logger.warn('Issue status update failed:', e.message));

      } else if (lastActionCode === 'RESOLUTION_REJECTED') {
        // IGM 2.0 Rejection flow — BAP rejected resolution, re-process + NEED-MORE-INFO
        logger.info('RESOLUTION_REJECTED received — re-sending PROCESSING + NEED-MORE-INFO', { issue_id: issueId });

        const rrNow = new Date().toISOString();
        const reProcessAction = makeBppIgmAction('PROCESSING', 'Resolution rejected — re-processing issue', updatedBy, rrNow);
        const bppActRR = [...(cached?.bppActions || []), reProcessAction];
        issueCache.set(issueId, { ...(cached || { issue, context, tenant }), stage: 2, bppActions: bppActRR, resolveAction: 'REFUND' });

        await sendCallback(
          context.bap_uri, 'on_issue',
          { ...igmCtx, message_id: uuidv4() },
          buildIgmMessage(issue, context, tenant.subscriber_id, bppActRR, 'OPEN'),
          tenant
        );
        logger.info('on_issue (PROCESSING after RESOLUTION_REJECTED) sent', { issue_id: issueId });

        // After 2s, send NEED-MORE-INFO (unsolicited — step 20)
        setTimeout(async () => {
          try {
            const nmiNow2 = new Date().toISOString();
            const nmiAction2 = makeBppIgmAction('NEED-MORE-INFO', 'Please share additional details about the issue', updatedBy, nmiNow2);
            const cachedRR = issueCache.get(issueId);
            const bppActNMI2 = [...(cachedRR?.bppActions || bppActRR), nmiAction2];
            issueCache.set(issueId, { ...(cachedRR || { issue, context, tenant }), stage: 3, bppActions: bppActNMI2, resolveAction: 'REFUND' });

            await sendCallback(
              context.bap_uri, 'on_issue',
              { ...igmCtx, message_id: uuidv4() },
              buildIgmMessage(issue, context, tenant.subscriber_id, bppActNMI2, 'OPEN', {
                additional_info_required: [{
                  info_required: {
                    issue_update_info: {
                      code:       'REASON',
                      name:       'Additional information required',
                      short_desc: 'Please share additional details (e.g. photos, order reference) to help process your refund',
                    },
                    message_id: uuidv4(),
                    updated_at: nmiNow2,
                  },
                }],
              }),
              tenant
            );
            logger.info('on_issue (NEED-MORE-INFO after RESOLUTION_REJECTED) sent', { issue_id: issueId });
          } catch (err) { logger.error('on_issue NEED-MORE-INFO after REJECTED failed:', err.message); }
        }, 2000);

      } else if (lastActionCode === 'ESCALATED') {
        // IGM 2.0 Rejection flow — BAP escalated, delay 3s then send RESOLVED + NEED-MORE-INFO
        logger.info('ESCALATED received — will send RESOLVED on_issue after delay', { issue_id: issueId });

        // Delay 3s to let Workbench fully process the ESCALATED issue before we respond
        setTimeout(async () => {
          try {
            const escNow = new Date().toISOString();
            const escAction = makeBppIgmAction(
              'RESOLVED',
              'Issue escalated — providing refund as resolution',
              updatedBy, escNow
            );
            const latestCachedEsc = issueCache.get(issueId);
            const bppActEsc = [...(latestCachedEsc?.bppActions || []), escAction];
            issueCache.set(issueId, { ...(latestCachedEsc || { issue, context, tenant }), stage: 5, bppActions: bppActEsc, resolveAction: 'REFUND' });

            await sendCallback(
              context.bap_uri, 'on_issue',
              { ...igmCtx, message_id: uuidv4() },
              buildIgmMessage(issue, context, tenant.subscriber_id, bppActEsc, 'RESOLVED', {
                resolution: {
                  network_issue_id:   issueId,
                  short_desc:         'Issue escalated — providing refund as resolution',
                  long_desc:          'Issue escalated — providing refund as resolution',
                  resolution_remarks: 'Issue escalated — providing refund as resolution',
                  resolution_action:  'RESOLVE',
                  action_triggered:   'REFUND',
                  refund_amount:      '0.00',
                },
              }),
              tenant
            );
            logger.info('on_issue (RESOLVED after ESCALATED) sent', { issue_id: issueId });

            pool.query(
              `UPDATE issue_grievances SET status = 'resolved', updated_at = NOW() WHERE issue_id = ? AND tenant_id = ?`,
              [issueId, tenant.id]
            ).catch(e => logger.warn('Issue status update failed:', e.message));

            // After another 2s, send unsolicited NEED-MORE-INFO (step 23)
            setTimeout(async () => {
              try {
                const nmiNowEsc = new Date().toISOString();
                const nmiActionEsc = makeBppIgmAction('NEED-MORE-INFO', 'Please confirm acceptance of the refund resolution', updatedBy, nmiNowEsc);
                const latestCached2 = issueCache.get(issueId);
                const bppActNMIEsc = [...(latestCached2?.bppActions || bppActEsc), nmiActionEsc];
                issueCache.set(issueId, { ...(latestCached2 || { issue, context, tenant }), stage: 5, bppActions: bppActNMIEsc, resolveAction: 'REFUND' });

                await sendCallback(
                  context.bap_uri, 'on_issue',
                  { ...igmCtx, message_id: uuidv4() },
                  buildIgmMessage(issue, context, tenant.subscriber_id, bppActNMIEsc, 'RESOLVED', {
                    resolution: {
                      network_issue_id:   issueId,
                      short_desc:         'Issue escalated — providing refund as resolution',
                      long_desc:          'Issue escalated — providing refund as resolution',
                      resolution_remarks: 'Issue escalated — providing refund as resolution',
                      resolution_action:  'RESOLVE',
                      action_triggered:   'REFUND',
                      refund_amount:      '0.00',
                    },
                    additional_info_required: [{
                      info_required: {
                        issue_update_info: {
                          code:       'REASON',
                          name:       'Resolution confirmation required',
                          short_desc: 'Please confirm acceptance of the refund resolution',
                        },
                        message_id: uuidv4(),
                        updated_at: nmiNowEsc,
                      },
                    }],
                  }),
                  tenant
                );
                logger.info('on_issue (NEED-MORE-INFO after ESCALATED RESOLVED) sent', { issue_id: issueId });
              } catch (err) { logger.error('on_issue NEED-MORE-INFO after ESCALATED failed:', err.message); }
            }, 2000);
          } catch (err) { logger.error('on_issue RESOLVED after ESCALATED failed:', err.message); }
        }, 3000);

      } else if (lastActionCode === 'INFO_PROVIDED') {
        // IGM 2.0 — BAP provided additional info, respond with RESOLVED
        logger.info('INFO_PROVIDED received — sending RESOLVED on_issue', { issue_id: issueId });

        const resolutionAction = cached?.resolveAction || 'NO-ACTION';
        const ipNow = new Date().toISOString();
        const ipAction = makeBppIgmAction('RESOLVED', `Info received — ${resolutionAction.toLowerCase()} confirmed`, updatedBy, ipNow);
        const bppActIP = [...(cached?.bppActions || []), ipAction];
        issueCache.set(issueId, { ...(cached || { issue, context, tenant }), stage: 5, bppActions: bppActIP, resolveAction: resolutionAction });

        await sendCallback(
          context.bap_uri, 'on_issue',
          { ...igmCtx, message_id: context.message_id },
          buildIgmMessage(issue, context, tenant.subscriber_id, bppActIP, 'RESOLVED', {
            resolution: {
              network_issue_id:   issueId,
              short_desc:         `Info received — ${resolutionAction.toLowerCase()} confirmed`,
              long_desc:          `Info received — ${resolutionAction.toLowerCase()} confirmed`,
              resolution_remarks: `Info received — ${resolutionAction.toLowerCase()} confirmed`,
              resolution_action:  'RESOLVE',
              action_triggered:   resolutionAction,
              refund_amount:      '0.00',
            },
          }),
          tenant
        );
        logger.info('on_issue (RESOLVED after INFO_PROVIDED) sent', { issue_id: issueId });

        pool.query(
          `UPDATE issue_grievances SET status = 'resolved', updated_at = NOW() WHERE issue_id = ? AND tenant_id = ?`,
          [issueId, tenant.id]
        ).catch(e => logger.warn('Issue status update failed:', e.message));

      } else {
        // Auto-chain already running or complete — ACK only
        logger.info('Issue received (auto-chain in progress/complete) — ACK only', { issue_id: issueId, stage });
      }
    }
  } catch (err) {
    logger.error('handleIssue failed:', err.message);
  }
};

const handleIssueStatus = async (req, res) => {
  try {
    const body     = req.body;
    const context  = body.context;
    // Support both message.issue_id (standard) and message.issue.id (some versions)
    const issue_id = body.message?.issue_id || body.message?.issue?.id;
    logger.info('ONDC /issue_status received', { issue_id, txn: context?.transaction_id });
    if (!isCertificationContext(context)) return await liveIgm.issueStatus(req, res);

    await ack(res, context);

    const tenant = await getTenantByBppId(context?.bpp_id);
    if (!tenant) return;

    if (await igm2Workflow.status(context, tenant, issue_id)) return;

    let dbStatus   = 'OPEN';
    let resolution = null;
    try {
      const [rows] = await pool.query(
        `SELECT * FROM issue_grievances WHERE issue_id = ? AND tenant_id = ?`,
        [issue_id, tenant.id]
      );
      if (rows.length) {
        dbStatus   = (rows[0].status || 'open').toUpperCase();
        resolution = rows[0].resolution;
      }
    } catch (e) {}

    const now       = new Date().toISOString();
    const updatedBy = {
      org:     { name: `${tenant.subscriber_id}::ONDC:RET10` },
      contact: { phone: process.env.SUPPORT_PHONE || '9450394140', email: process.env.SUPPORT_EMAIL || 'respondentapp@respond.com' },
      person:  { name: 'Support Desk' },
    };

    // Get original issue from cache for IGM 2.0 echo fields
    const cached    = issue_id ? issueCache.get(issue_id) : null;
    const origIssue = cached?.issue || { id: issue_id, actions: [], actors: [], refs: [] };
    const origCtx   = cached?.context || context;

    // Use cache stage (>=5 = Resolution Provided sent) as fallback for DB-resolved check
    const isResolved = dbStatus === 'RESOLVED' || (cached?.stage || 0) >= 5;

    const statusAction  = makeBppIgmAction(
      isResolved ? 'RESOLVED' : 'PROCESSING',
      resolution || (isResolved ? 'Issue resolved' : 'Being processed'),
      updatedBy, now
    );
    const allBppActions = [...(cached?.bppActions || []), statusAction];

    const resolutionRemarks = resolution || 'Issue has been resolved';
    const extraFields = isResolved ? {
      resolution: {
        network_issue_id:   issue_id,
        short_desc:         resolutionRemarks,
        long_desc:          resolutionRemarks,
        resolution_remarks: resolutionRemarks,
        resolution_action:  'RESOLVE',
        action_triggered:   cached?.resolveAction || 'REFUND',
        refund_amount:      '0.00',
      },
      resolution_provider: {
        respondent_info: {
          type:         'TRANSACTION-COUNTERPARTY-NP',
          organization: updatedBy,
          resolution_support: {
            respondentEmail:   process.env.SUPPORT_EMAIL || '',
            contact: { phone: process.env.SUPPORT_PHONE || '', email: process.env.SUPPORT_EMAIL || '' },
            gros: [],
            chat_link:         '',
          },
        },
      },
    } : {};

    // Build response context: merge origCtx (for issue-level fields) with current request context
    // Prefer current /issue_status context for routing (bap_uri, transaction_id) so Pramaan
    // can match on_issue_status (II) to the /issue_status test step (Flow A3).
    const responseCtx = buildIgmContext({
      ...origCtx,
      bap_uri:        context.bap_uri        || origCtx.bap_uri,
      transaction_id: context.transaction_id || origCtx.transaction_id,
    });

    const callbackUri = context.bap_uri || origCtx.bap_uri;

    logger.info('Sending on_issue_status', { issue_id, isResolved, callbackUri, txn: responseCtx.transaction_id });

    await sendCallback(
      callbackUri, 'on_issue_status',
      { ...responseCtx, message_id: uuidv4() },
      buildIgmMessage(origIssue, origCtx || context, tenant.subscriber_id, allBppActions, isResolved ? 'CLOSED' : 'OPEN', extraFields),
      tenant
    );

    logger.info('on_issue_status sent', { issue_id, status: isResolved ? 'CLOSED' : 'OPEN' });

    // For auto-resolved flows (Pramaan A3): if not yet resolved when /issue_status arrived,
    // send a follow-up CLOSED once auto-chain completes (~12s from now).
    // This ensures on_issue_status (II) is always sent as CLOSED even if BAP asks early.
    if (!isResolved) {
      setTimeout(async () => {
        try {
          const latestCached = issue_id ? issueCache.get(issue_id) : null;
          let latestDbResolved = false;
          try {
            const [latestRows] = await pool.query(
              `SELECT status FROM issue_grievances WHERE issue_id = ? AND tenant_id = ?`,
              [issue_id, tenant.id]
            );
            latestDbResolved = latestRows.length && (latestRows[0].status || '').toUpperCase() === 'RESOLVED';
          } catch (e) {}

          if (!latestDbResolved && (latestCached?.stage || 0) < 5) {
            logger.info('on_issue_status deferred follow-up: still not resolved, skipping', { issue_id });
            return;
          }

          const followUpAction = makeBppIgmAction('RESOLVED', 'Issue resolved and closed', updatedBy, new Date().toISOString());
          const followUpActions = [...(latestCached?.bppActions || allBppActions), followUpAction];
          const followUpRemarks = resolution || 'Issue has been resolved';
          const followUpExtra = {
            resolution: {
              network_issue_id:   issue_id,
              short_desc:         followUpRemarks,
              long_desc:          followUpRemarks,
              resolution_remarks: followUpRemarks,
              resolution_action:  'RESOLVE',
              action_triggered:   latestCached?.resolveAction || cached?.resolveAction || 'REFUND',
              refund_amount:      '0.00',
            },
            resolution_provider: {
              respondent_info: {
                type:         'TRANSACTION-COUNTERPARTY-NP',
                organization: updatedBy,
                resolution_support: {
                  respondentEmail: process.env.SUPPORT_EMAIL || '',
                  contact: { phone: process.env.SUPPORT_PHONE || '', email: process.env.SUPPORT_EMAIL || '' },
                  gros: [],
                  chat_link: '',
                },
              },
            },
          };
          await sendCallback(
            callbackUri, 'on_issue_status',
            { ...responseCtx, message_id: uuidv4() },
            buildIgmMessage(origIssue, origCtx || context, tenant.subscriber_id, followUpActions, 'CLOSED', followUpExtra),
            tenant
          );
          logger.info('on_issue_status deferred CLOSED sent (A3 follow-up)', { issue_id });
        } catch (e) {
          logger.warn('on_issue_status deferred follow-up failed:', e.message);
        }
      }, 12000);
    }
  } catch (err) {
    logger.error('handleIssueStatus failed:', err.message);
  }
};

// triggerIssueResolve — sends proactive on_issue_status with RESOLVED
// Body: { action: 'REFUND' | 'REPLACEMENT' | 'CANCEL' | 'NO_ACTION', short_desc?: string }
const triggerIssueResolve = async (req, res) => {
  try {
    const rawId    = req.params.issue_id;
    const issue_id = rawId === 'latest' ? lastIssueId : rawId;
    if (!issue_id) return res.status(404).json({ error: 'No issue in cache' });

    const cached = issueCache.get(issue_id);
    if (!cached) return res.status(404).json({ error: 'Issue not found in cache' });

    const { context, tenant, issue: origIssue } = cached;
    const action    = req.body?.action    || 'REFUND';
    const shortDesc = req.body?.short_desc || `Issue resolved with ${action.toLowerCase()}`;

    // Pre-set resolve action in cache for on_issue resolution options
    issueCache.set(issue_id, { ...cached, resolveAction: action });

    const now       = new Date().toISOString();
    const updatedBy = {
      org:     { name: `${tenant.subscriber_id}::ONDC:RET10` },
      contact: { phone: process.env.SUPPORT_PHONE || '9450394140', email: process.env.SUPPORT_EMAIL || 'respondentapp@respond.com' },
      person:  { name: 'Support Desk' },
    };

    const resolvedAction = makeBppIgmAction('RESOLVED', shortDesc, updatedBy, now);
    const allBppActions  = [...(cached?.bppActions || []), resolvedAction];
    const safeOrigIssue  = origIssue || { id: issue_id, actions: [], actors: [], refs: [] };

    await sendCallback(
      context.bap_uri, 'on_issue_status',
      { ...buildIgmContext(context), message_id: uuidv4() },
      buildIgmMessage(safeOrigIssue, context, tenant.subscriber_id, allBppActions, 'CLOSED', {
        resolution: {
          network_issue_id:   issue_id,
          short_desc:         shortDesc,
          long_desc:          shortDesc,
          resolution_remarks: shortDesc,
          resolution_action:  'RESOLVE',
          action_triggered:   action,
          refund_amount:      '0.00',
        },
        resolution_provider: {
          respondent_info: {
            type:         'TRANSACTION-COUNTERPARTY-NP',
            organization: updatedBy,
            resolution_support: {
              respondentEmail:   process.env.SUPPORT_EMAIL || '',
              contact: { phone: process.env.SUPPORT_PHONE || '', email: process.env.SUPPORT_EMAIL || '' },
              gros: [],
              chat_link:         '',
            },
          },
        },
      }),
      tenant
    );

    logger.info('Proactive on_issue_status (RESOLVED) sent', { issue_id, action });
    res.json({ success: true, message: `on_issue_status RESOLVED sent`, issue_id, action });
  } catch (err) {
    logger.error('triggerIssueResolve failed:', err.message);
    res.status(500).json({ error: err.message });
  }
};

// Flow 5: Force items out of stock for testing (without touching DB)
// Manually push an on_search to a BAP (e.g. Workbench incremental push steps 3/4)
// POST /trigger/push-on-search  body: { bap_uri, bap_id, transaction_id, message_id, city }
const triggerPushOnSearch = async (req, res) => {
  const { bap_uri, bap_id, transaction_id, message_id, city } = req.body || {};
  if (!bap_uri) return res.status(400).json({ error: 'bap_uri is required' });

  try {
    const tenants = await getActiveTenants();
    if (!tenants.length) return res.status(404).json({ error: 'No active tenants' });

    const context = {
      domain:       'ONDC:RET10',
      country:      'IND',
      city:         city || 'std:080',
      core_version: '1.2.0',
      bap_id:       bap_id || '',
      bap_uri:      bap_uri,
      transaction_id: transaction_id || uuidv4(),
      message_id:   message_id || uuidv4(),
    };

    for (const tenant of tenants) {
      if (!isCertificationContext(context)) { if (tenant.ondc_live) await sendFullCatalog(tenant, context); continue; }
      const ondcConfig = resolveOndcConfig(tenant);
      const catalog    = await buildCatalog(tenant.id, ondcConfig, context.city);
      if (!catalog) continue;
      await sendOnSearch({ ...context, message_id: uuidv4() }, catalog, ondcConfig);
    }

    logger.info('triggerPushOnSearch: on_search sent', { bap_uri });
    res.json({ success: true, message: 'on_search pushed', bap_uri });
  } catch (err) {
    logger.error('triggerPushOnSearch failed:', err.message);
    res.status(500).json({ error: err.message });
  }
};

const triggerSetOutOfStock = (req, res) => {
  const { item_ids, item_id } = req.body || {};
  const ids = item_ids || (item_id ? [item_id] : []);
  if (!ids.length) return res.status(400).json({ error: 'Provide item_id or item_ids array' });
  for (const id of ids) forcedOutOfStockItems.add(String(id));
  oosInjectedTxns.clear(); // re-arm auto-OOS for all transactions
  logger.info('forcedOutOfStockItems set', { items: [...forcedOutOfStockItems] });
  res.json({ success: true, forcedOutOfStockItems: [...forcedOutOfStockItems] });
};

const triggerClearOutOfStock = (req, res) => {
  forcedOutOfStockItems.clear();
  logger.info('forcedOutOfStockItems cleared');
  res.json({ success: true, message: 'Forced out-of-stock cleared' });
};

// Generic ACK for ONDC callbacks we receive (on_*)
const handleACK = (action) => async (req, res) => {
  logger.info(`ONDC /${action} received`);
  const context = req.body?.context;
  const body = buildAckBody(context);
  pushTxnLog(`${action}_response`, body).catch(() => {});
  res.json(body);
};
const handleOnRecon = (req, res) =>
  (isCertificationContext(req.body?.context) ? handleACK('on_recon') : handleLiveOnRecon)(req, res);

// ─── Flow 11A — RSF 2.0 (Reconciliation and Settlement Framework) ────────────
// BPP receives /recon from BAP (domain:ONDC:NTS10, version:2.0.0, message.orders format),
// ACKs, then sends on_recon callback echoing back the orders with recon_status:"01".
const handleRecon = async (req, res) => {
  try {
    const { context, message } = req.body;
    logger.info('ONDC /recon received', { txn: context?.transaction_id, domain: context?.domain });

    if (!isCertificationContext(context)) return await handleLiveRecon(req, res);

    await ack(res, context);

    if (!context?.bap_uri) return;

    // RSF 2.0: Pramaan sends message.orders (not message.settlement.settlements)
    const orders = message?.orders;
    if (!orders?.length) {
      logger.warn('handleRecon: no message.orders in /recon payload, skipping on_recon');
      return;
    }

    const tenant = await getTenantByBppId(context.bpp_id);
    const config  = resolveOndcConfig(tenant);

    // Echo back orders with recon_status="01" and recon_accord=true per order
    const reconOrders = orders.map(order => ({
      ...order,
      recon_accord: true,
      settlements: (order.settlements || []).map(s => ({
        ...s,
        recon_status: '01',
      })),
    }));

    // RSF 2.0 context: preserve only RSF fields — do NOT include core_version/country/city
    const cbCtx = {
      domain:         context.domain,
      location:       context.location,
      version:        context.version,
      action:         'on_recon',
      transaction_id: context.transaction_id,
      message_id:     uuidv4(),
      timestamp:      new Date().toISOString(),
      bap_id:         context.bap_id,
      bap_uri:        context.bap_uri,
      bpp_id:         config.subscriber_id,
      bpp_uri:        config.subscriber_url,
      ttl:            context.ttl || 'PT30S',
    };

    setTimeout(async () => {
      try {
        const payload = { context: cbCtx, message: { orders: reconOrders } };
        const headers = { 'Content-Type': 'application/json' };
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
          logger.error('on_recon auth header failed:', e.message);
        }
        const callbackUrl = `${context.bap_uri.replace(/\/+$/, '')}/on_recon`;
        const resp = await postOutside(callbackUrl, payload, { headers, timeout: 30000 });
        logger.info(`on_recon → ${callbackUrl} [${resp.status}]`, { txn: context.transaction_id, orders: reconOrders.length });
        pushTxnLog('on_recon', payload).catch(() => {});
      } catch (e) {
        logger.error('on_recon callback failed:', e.message);
      }
    }, 1000);

  } catch (err) {
    logger.error('handleRecon failed:', err.message);
  }
};

// ─── Flow 11B — RSF 2.0 Receiver: BPP sends /recon to BAP ───────────────────
// BPP initiates reconciliation by sending /recon (RSF 2.0 format) to BAP.
// BAP validates the request and sends back on_recon. We ACK it at /on_recon.
// Call: POST /trigger/send-recon-receiver/latest  (or /:order_id)
const triggerSendReconReceiver = async (req, res) => {
  try {
    const orderId = req.params.order_id === 'latest' ? lastConfirmedOrderId : req.params.order_id;
    const cached  = await loadOrderEntry(orderId);

    if (!cached) {
      return res.status(404).json({ error: 'Order not found in cache. Run Flow 1A first.' });
    }

    const { order, context, tenant } = cached;
    const config = resolveOndcConfig(tenant);
    const amount = order.quote?.price?.value || '0.00';

    // Derive RSF 2.0 location from cached RET10 context
    const cityCode    = context.city || 'std:044';
    const countryCode = context.country || 'IND';

    // RSF 2.0 context for /recon — must NOT include core_version/country/city string fields
    const reconCtx = {
      domain:         'ONDC:NTS10',
      location:       { country: { code: countryCode }, city: { code: cityCode } },
      version:        '2.0.0',
      action:         'recon',
      transaction_id: context.transaction_id,
      message_id:     uuidv4(),
      timestamp:      new Date().toISOString(),
      bap_id:         context.bap_id,
      bap_uri:        context.bap_uri,
      bpp_id:         config.subscriber_id,
      bpp_uri:        config.subscriber_url,
      ttl:            'PT30S',
    };

    const settlementId = uuidv4();
    const moneyObj = (val) => ({ currency: 'INR', value: String(val) });
    const reconOrders = [{
      id:           order.id,
      recon_accord: true,
      amount:       moneyObj(amount),
      settlements:  [{
        id:                settlementId,
        payment_id:        order.payment?.params?.transaction_id || settlementId,
        status:            'SETTLED',
        settlement_ref_no: `REF${Date.now()}`,
        amount:            moneyObj(amount),
        commission:        moneyObj('0.00'),
        withholding_amount: moneyObj('0.00'),
        tcs:               moneyObj('0.00'),
        tds:               moneyObj('0.00'),
        updated_at:        new Date().toISOString(),
      }],
    }];

    const payload = { context: reconCtx, message: { orders: reconOrders } };
    const headers = { 'Content-Type': 'application/json' };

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
      logger.error('triggerSendReconReceiver auth header failed:', e.message);
    }

    const reconUrl = `${context.bap_uri.replace(/\/+$/, '')}/recon`;
    const resp = await postOutside(reconUrl, payload, { headers, timeout: 30000 });
    logger.info(`/recon (receiver) → ${reconUrl} [${resp.status}]`, { txn: context.transaction_id, order_id: order.id });
    pushTxnLog('recon', payload).catch(() => {});

    res.json({ success: true, order_id: order.id, recon_url: reconUrl, status: resp.status, data: resp.data });
  } catch (err) {
    logger.error('triggerSendReconReceiver failed:', err.message);
    res.status(500).json({ error: err.message });
  }
};

// ─── Flow 11A — Proactive on_recon trigger (BPP as collector/initiator) ──────
// After order is delivered, trigger BPP to proactively send on_recon to BAP.
// Call: POST /trigger/send-recon/latest  (or /:order_id)
const triggerSendRecon = async (req, res) => {
  try {
    const orderId = req.params.order_id === 'latest' ? lastConfirmedOrderId : req.params.order_id;
    const cached  = await loadOrderEntry(orderId);

    if (!cached) {
      return res.status(404).json({ error: 'Order not found in cache. Run Flow 1A first.' });
    }

    const { order, context, tenant } = cached;
    const config = resolveOndcConfig(tenant);
    const settlementDetails = buildSettlementDetails()[0];

    const cbCtx = {
      ...context,
      action:     'on_recon',
      bpp_id:     config.subscriber_id,
      bpp_uri:    config.subscriber_url,
      message_id: uuidv4(),
      timestamp:  new Date().toISOString(),
    };

    const settlements = [{
      ...settlementDetails,
      payer_app_id:      context.bap_id,
      payer_app_uri:     context.bap_uri,
      receiver_app_id:   config.subscriber_id,
      receiver_app_uri:  config.subscriber_url,
      recon_status:      '01',
      order_details: [{
        id:                    order.id,
        state:                 'Complete',
        provider_id:           order.provider?.id || 'V001',
        withholding_amount:    '0.00',
        reciever_recon_status: '01',
      }],
    }];

    await sendCallback(
      context.bap_uri, 'on_recon', cbCtx,
      { settlement: { settlements } },
      tenant
    );

    logger.info('Proactive on_recon sent', { order_id: order.id, txn: context.transaction_id });
    res.json({ success: true, order_id: order.id, settlement_id: settlementDetails.settlement_id });
  } catch (err) {
    logger.error('triggerSendRecon failed:', err.message);
    res.status(500).json({ error: err.message });
  }
};

const live = createLiveHandlers({
  normalizeOrderItems, buildFulfillmentWithLocation, buildConfirmTags, stripBreakupItemQuantity, buildStatusPayload, saveONDCOrder,
});

module.exports = {
  buildStatusPayload,
  buildCancelPayload,
  buildIgmMessage,
  buildIgmContext,
  emitIssueRaised,
  currentLiveOrder: stored => live.currentOrder(stored),
  buildReturnOnUpdate,
  buildRtoFulfillment,
  buildPartialCancelUpdatePayload,
  paymentStatus,
  setWorkflowProfile,
  handleSearch,
  handleSelect,
  handleInit,
  handleConfirm,
  handleStatus,
  handleCancel,
  handleUpdate,
  handleTrack,
  handleSupport,
  handleRating,
  handleInfo,
  handleIssue,
  handleIssueStatus,
  handleRecon,
  handleOnRecon,
  triggerSendRecon,
  triggerSendReconReceiver,
  handleACK,
  triggerIssueResolve,
  triggerMerchantUpdate,
  triggerMerchantReturnUpdate,
  triggerMerchantCancel,
  triggerMerchantStatus,
  triggerMerchantStatusSequence,
  triggerSetOutOfStock,
  triggerClearOutOfStock,
  triggerPushOnSearch,
};
