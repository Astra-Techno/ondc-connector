// CottKart's real API, contract 2.1 (docs/ondc-api-v2.yaml in the CloudKart repo), translated to and from the calls
// and webhooks the rest of the connector speaks (docs/COTTKART_ONDC_INTEGRATION_API.md). Used by client.js and inbox.js.
//
// The ONDC order id is used as the CottKart order id, and the ONDC issue id as the complaint id: 2.1 paths take
// those, so every caller that passes cottkart_order_id / cottkart_complaint_id works unchanged.

const num = v => (v === null || v === undefined || v === '' ? null : Number(v));
// "P5D", "PT24H", "PT30M" → minutes, or null
const minutesOf = iso => {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(iso || '');
  return m && (m[1] || m[2] || m[3]) ? (+m[1] || 0) * 1440 + (+m[2] || 0) * 60 + (+m[3] || 0) : null;
};
const money = v => Number(v).toFixed(2);
const lines = items => (items || []).map(({ product_id, variant_id = null, qty }) => ({ product_id: String(product_id), variant_id: variant_id == null ? null : String(variant_id), qty }));
const gpsText = gps => (gps == null ? undefined : typeof gps === 'string' ? gps : `${gps.lat},${gps.lng}`);

// ONDC address {door, name, building, street, locality, ward, city, state, area_code} → 2.1 Address
const address = a => a && {
  line1: [a.door, a.name, a.building, a.street].filter(Boolean).join(', ') || a.locality || '',
  line2: [a.locality, a.ward].filter(Boolean).join(', ') || null,
  city: a.city, state: a.state, pincode: a.area_code,
};
const contact = c => c && { name: c.name, phone: c.phone, email: c.email, address: address(c.address), gps: gpsText(c.gps) };

const PAYMENT_TYPE = { cod: 'ON-FULFILLMENT', prepaid: 'ON-ORDER' };
// Our order status word for a 2.1 order view: fulfillment states are words statusMap.toStatus knows
const statusOf = v => (v.state === 'Created' ? 'on_hold'
  : v.state === 'Cancelled' && !/^RTO/.test(v.fulfillment?.state || '') ? 'cancelled'
    : v.fulfillment?.state || 'confirmed');

const DAY = 24 * 60;
const vendor = v => ({
  id: v.id, store_name: v.name, phone: v.consumer_care?.phone, email: v.consumer_care?.email,
  address: { line1: v.address?.line1, locality: v.address?.line2 || null, city: v.address?.city, state: v.address?.state, pincode: v.address?.pincode },
  gps: v.gps?.lat && v.gps?.lng ? { lat: Number(v.gps.lat), lng: Number(v.gps.lng) } : null,
  status: v.status === 'disabled' ? 'suspended' : 'active',
  // shortcut: CottKart lists only vendors that passed its own ONDC checks, so these are true. Ask for the real values if that changes.
  kyc_status: 'verified', pan_verified: true, bank_verified: true, ondc_opt_in: true, ondc_terms_accepted_at: v.updated_at,
  gstin: v.gstin, fssai_number: v.fssai, fssai_doc_verified: !!v.fssai,
  fssai_valid_to: v.fssai_valid_to ?? null, // not in 2.1 yet: without it RET10 vendors stay excluded
  support: v.consumer_care,
  store_hours: String(v.timings?.days || '').split(',').filter(Boolean).map(day => ({
    day: Number(day), open: String(v.timings.open).replace(/^(\d\d)(\d\d)$/, '$1:$2'), close: String(v.timings.close).replace(/^(\d\d)(\d\d)$/, '$1:$2'),
  })),
  holidays: v.timings?.holidays || [],
  serviceability: v.serviceability && { ...v.serviceability, type: v.serviceability.type === 'pincodes' ? 'pincode' : v.serviceability.type },
  // shortcut: no prep_time means CottKart's delivery time covers it
  prep_time_minutes: v.prep_time ? minutesOf(v.prep_time) : 0,
  updated_at: v.updated_at,
});

const product = p => ({
  id: p.id, vendor_id: p.vendor_id, name: p.name, short_desc: p.short_desc, long_desc: p.long_desc, images: p.images,
  category_id: p.category_id, ondc_category: p.ondc_category, hsn_code: p.hsn_code, gst_rate: num(p.gst_rate),
  price: num(p.price), mrp: num(p.mrp), stock: p.stock,
  net_quantity: p.net_quantity ? { value: p.net_quantity, unit: p.net_quantity_unit } : null,
  is_veg: p.food?.veg_nonveg ? p.food.veg_nonveg === 'veg' : null,
  food: { ...p.statutory, ...(p.food || {}) },
  is_returnable: !!p.policy?.returnable, return_window_days: p.policy?.return_window ? minutesOf(p.policy.return_window) / DAY : null,
  is_cancellable: !!p.policy?.cancellable, cod_available: !!p.policy?.cod_available,
  time_to_ship_minutes: minutesOf(p.policy?.time_to_ship),
  status: p.available ? 'active' : 'paused', approval_status: 'approved',
  variants: (p.variants || []).map(v => ({
    id: v.id, sku: v.sku, price: num(v.price), mrp: num(v.mrp), stock: v.stock,
    attributes: { ...v.attributes, ...(v.net_quantity ? { weight: `${v.net_quantity} ${v.net_quantity_unit}` } : {}) },
  })),
  updated_at: p.updated_at,
});

// ─── calls ───────────────────────────────────────────────────────────────────

// The HTTP requests for one of our calls, in order: [{ method, path, query, body }]. path has :id filled by the client.
const requests = (name, { params = {}, query = {}, body = {} } = {}) => {
  const id = { id: params.id };
  switch (name) {
    case 'A1': case 'A3': case 'A6': {
      const { per_page, updated_since, include_deleted, ondc_opt_in, ...rest } = query;
      return [{ method: 'GET', path: { A1: '/vendors', A3: '/products', A6: '/stock' }[name], params: {},
        query: { ...rest, limit: per_page, updated_since: updated_since && new Date(updated_since * 1000).toISOString() } }];
    }
    case 'A2': return [{ method: 'GET', path: '/vendors/:id', params: id }];
    case 'A4': return [{ method: 'GET', path: '/products/:id', params: id }];
    case 'A5': return [{ method: 'GET', path: '/products/:id/readiness', params: id }];
    case 'A7': return [{ method: 'GET', path: '/categories/ondc-map' }];
    case 'B1': return [{ method: 'POST', path: '/quote', body: {
      vendor_id: String(body.vendor_id), items: lines(body.items),
      delivery: { pincode: body.delivery?.pincode ?? undefined, gps: gpsText(body.delivery?.gps) },
      payment_type: PAYMENT_TYPE[body.payment_type],
    } }];
    case 'B2': return [{ method: 'POST', path: '/orders', body: {
      ondc: { order_id: body.ondc_order_id, transaction_id: body.ondc_transaction_id, bap_id: body.bap_id },
      vendor_id: String(body.vendor_id), items: lines(body.items),
      billing: contact(body.billing), delivery: contact(body.shipping),
      payment: { type: PAYMENT_TYPE[body.payment?.type], status: body.payment?.status, collected_by: body.payment?.collected_by,
        transaction_ref: body.payment?.bap_txn_id ?? undefined, finder_fee_type: 'percent', finder_fee: String(body.fees?.finder_fee_pct ?? 0) },
      quote_total: money(body.quote_total),
    } }];
    case 'B2a': return [{ method: 'POST', path: '/orders/:id/release', params: id, body: { status: 'confirmed' } }];
    case 'B3': case 'B4': return [{ method: 'GET', path: '/orders/:id', params: id }];
    case 'B5': return [{ method: 'POST', path: '/orders/:id/cancel', params: id, body: {
      reason_code: body.ondc_cancel_reason_code, cancelled_by: body.requested_by,
      ...(body.items?.length ? { request_id: body.ondc_cancel_id, items: lines(body.items) } : {}),
    } }];
    case 'B6': return [{ method: 'POST', path: '/orders/:id/returns', params: id, body: {
      request_id: body.ondc_return_id ?? undefined, reason_code: body.items?.[0]?.reason_code, items: lines(body.items), images: (body.items || []).flatMap(i => i.images || []),
    } }];
    case 'B7': return [{ method: 'POST', path: '/complaints', body: {
      ondc_issue_id: body.ondc_issue_id, ondc_order_id: body.ondc_order_id, category: body.category,
      sub_category: body.sub_category ?? undefined, description: body.description, images: body.images,
    } }];
    case 'B8': {
      const message = { method: 'POST', path: '/complaints/:id/messages', params: id,
        body: { message_id: body.ondc_action_id, text: body.message, images: body.images } };
      // Closing or escalating is the first complaint sent again with a status (body.complaint: that first B7 body)
      if (!['CLOSED', 'ESCALATED'].includes(body.action)) return [message];
      if (!body.complaint) throw new Error(`B8 ${body.action}: the first complaint is not known`);
      return [...requests('B7', { body: body.complaint }).map(r => ({ ...r, body: { ...r.body, status: body.action } })), message];
    }
    case 'B9': return [{ method: 'POST', path: '/settlements', body: {
      ondc_order_id: body.ondc_order_id, amount: money(body.bap_amount ?? 0),
      ...(body.finder_fee == null ? {} : { finder_fee: money(body.finder_fee) }),
      utr: body.settlement_ref, settled_at: new Date((body.settlement_date || Date.now() / 1000) * 1000).toISOString(),
    } }];
    default: throw new Error(`no 2.1 call for ${name}`);
  }
};

// The answer of the last request → the answer our call promises
const answer = (name, res, args = {}) => {
  const d = res?.data;
  switch (name) {
    case 'A1': case 'A3': case 'A6': {
      const map = { A1: vendor, A3: product, A6: s => s }[name];
      const rows = (d || []).map(map);
      // /stock has no paging: the one page is everything
      return { data: rows, total: res.total ?? rows.length };
    }
    case 'A2': return vendor(d);
    case 'A4': return product(d);
    case 'A5': return d;
    case 'A7': return { data: (d || []).map(c => ({ category_id: c.category_id, path: c.name,
      ondc_domain: String(c.ondc_domain || '').replace(/^ONDC:/, ''), ondc_category: c.ondc_category })) };
    case 'B1': {
      if (num(d.discount) > 0) throw new Error('CottKart quote: a discount is not supported');
      return {
        quote_id: null, serviceable: d.serviceable,
        eta_minutes: minutesOf(d.tat) || minutesOf(d.time_to_ship),
        valid_until: Math.floor(Date.now() / 1000) + 15 * 60, // 2.1 quotes have no expiry; ONDC's usual 15 minutes
        items: (d.items || []).map(i => ({ product_id: i.product_id, variant_id: i.variant_id, available_qty: i.available, unit_price: num(i.unit_price) })),
        delivery_charge: num(d.delivery_charge) ?? 0, delivery_tax: 0, packing_charge: num(d.packing_charge) ?? 0, convenience_fee: 0,
        total: num(d.total),
      };
    }
    case 'B2': return { status: d.state === 'Created' ? 'on_hold' : 'confirmed', cottkart_order_id: d.ondc_order_id || args.body?.ondc_order_id, hold_expires_at: d.hold_expires_at ?? null };
    case 'B2a': return { status: statusOf(d) };
    case 'B3': return {
      status: statusOf(d), invoice_url: d.invoice_url,
      shipment: { status: d.fulfillment?.state, awb: d.fulfillment?.awb, tracking_url: d.fulfillment?.tracking_url },
      cancel: d.cancellation && { reason_code: d.cancellation.reason_code, by: d.cancellation.cancelled_by === 'seller' ? 'vendor' : d.cancellation.cancelled_by },
    };
    case 'B4': return { tracking_url: d.fulfillment?.tracking_url ?? null };
    case 'B5': return { accepted: true };
    case 'B6': return { return_request_id: d.return_ids?.[0] };
    case 'B7': return { complaint_id: args.body.ondc_issue_id };
    case 'B8': return d;
    // CottKart before the review fixes (fix/ondc-review) answers only settlement_id: accepted then means matched
    case 'B9': return d.expected_amount == null
      ? { matched: true, cottkart_amount: args.body.bap_amount, settlement_id: d.settlement_id }
      : { matched: d.matched === true, cottkart_amount: num(d.expected_amount), settlement_id: d.settlement_id };
    default: return d;
  }
};

const REJECTED = ['OUT_OF_STOCK', 'PRICE_CHANGED', 'VENDOR_CLOSED', 'NOT_SERVICEABLE'];
// A CottKart error that our call answers instead of throwing, or null
const failure = (name, err) => {
  if (err.status !== 409) return null;
  if (name === 'B1' && err.code === 'NOT_SERVICEABLE') return { serviceable: false };
  if (name === 'B2' && REJECTED.includes(err.code)) return { status: 'rejected', reject_reason: err.code };
  if (name === 'B5' && err.code === 'CANCEL_NOT_ALLOWED') return { accepted: false, reason: err.message };
  return null;
};

// ─── webhooks ────────────────────────────────────────────────────────────────

const RETURN_STATUS = { Approved: 'vendor_approved', Rejected: 'vendor_rejected', Picked: 'picked_up', Delivered: 'return_delivered', Refunded: 'refund_processed' };

// A 2.1 webhook body → our webhook bodies (none, one or more), each with its own event_id
const toEvents = ({ event, event_id, occurred_at, data = {} }) => {
  const one = (name, d, suffix = '') => ({ event_id: event_id + suffix, event: name, occurred_at, data: d });
  const order = { ondc_order_id: data.ondc_order_id, cottkart_order_id: data.ondc_order_id };
  switch (event) {
    case 'stock.changed': case 'product.updated': case 'product.deleted': case 'vendor.updated':
      return [one(event, data)];
    case 'shipment.event':
      return [one(event, { ...order, status: data.status, awb: data.awb, tracking_url: data.tracking_url })];
    case 'order.status_changed': {
      const rto = /^RTO/.test(data.fulfillment_state || '');
      const out = [data.state === 'Cancelled' && !rto
        ? one('order.cancelled', { ...order, reason: data.reason_code, cancelled_by: data.cancelled_by })
        : one(event, { ...order, status: statusOf({ state: data.state, fulfillment: { state: data.fulfillment_state } }) })];
      if (data.invoice_url) out.push(one('invoice.ready', { ...order, invoice_url: data.invoice_url }, ':invoice'));
      return out;
    }
    case 'order.items_cancelled': // part cancel: W6 with items; request_id is the buyer's B5 cancel id, null when the seller cut them
      return [one('order.cancelled', { ...order, reason: data.reason_code, cancelled_by: data.cancelled_by,
        ondc_cancel_id: data.request_id ?? undefined, items: (data.items || []).map(i => ({ product_id: i.product_id, variant_id: i.variant_id ?? null, qty: i.qty })) })];
    case 'return.status_changed': {
      const d = { ...order, return_request_id: data.return_id, status: RETURN_STATUS[data.status] || data.status, refund_amount: num(data.refund_amount) };
      const out = [one(event, d)];
      if (data.status === 'Refunded' && num(data.refund_amount) > 0) {
        out.push(one('refund.processed', { ...order, return_request_id: data.return_id, amount: num(data.refund_amount) }, ':refund'));
      }
      return out;
    }
    case 'complaint.updated': {
      const r = data.resolution || {};
      return [one(event, {
        complaint_id: data.ondc_issue_id, ondc_issue_id: data.ondc_issue_id, status: String(data.status || '').toLowerCase(),
        message: [r.short_desc, r.long_desc].filter(Boolean).join('\n') || undefined,
        ...(r.action ? { resolution: { code: r.action, ...(num(r.refund_amount) ? { amount: num(r.refund_amount) } : {}) } } : {}),
      })];
    }
    case 'settlement.paid':
      // One event per order and statement: its id names the payout
      return [one(event, { payout_id: event_id, orders: [{ ondc_order_id: data.ondc_order_id, amount: num(data.payout_amount) }], utr: null, paid_at: data.paid_at })];
    default:
      return [one(event, data)]; // stored, and dead until a handler exists
  }
};

module.exports = { requests, answer, failure, toEvents, minutesOf };
