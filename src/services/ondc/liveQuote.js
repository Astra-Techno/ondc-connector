// Quotes for live orders: CottKart decides price, stock and delivery (B1); this turns its answer into the
// certified quote shape and keeps what was agreed, so /confirm can be checked against /init.
const { pool } = require('../../config/database');
const { cottkartClient, toOndcError } = require('../cottkart/client');
const { fromItemId } = require('../cottkart/itemId');
const { decrypt } = require('../../utils/secretBox');
const { SELLER, makeError } = require('../../utils/ondcErrors');
const { buildQuote } = require('./order.service');
const logger = require('../../utils/logger');

const FEE_TYPE = '@ondc/org/buyer_app_finder_fee_type';
const FEE_AMOUNT = '@ondc/org/buyer_app_finder_fee_amount';

// CottKart sends unix seconds; ISO text is accepted too. → milliseconds
const toMillis = value => (typeof value === 'number' ? value * 1000 : Date.parse(value));

const sellerConfig = async tenantId => {
  const [[config]] = await pool.query('SELECT * FROM tenant_ondc_config WHERE tenant_id = ? AND is_active = 1 LIMIT 1', [tenantId]);
  return config || null;
};

// The vendor under the names the certified builders read. The PAN is characters 3-12 of every GSTIN.
const liveVendor = row => row && {
  ...row,
  gps: row.gps || (row.latitude !== null && row.longitude !== null ? `${row.latitude},${row.longitude}` : null),
  phone: row.phone || row.support_phone,
  email: row.email || row.support_email,
  address: row.address || [row.address_line1, row.locality].filter(Boolean).join(', '),
  gst_number: row.gstin,
  pan_number: row.pan || (row.gstin?.length === 15 ? row.gstin.slice(2, 12) : null),
};
// The certified builders fill these with sample values when they are empty, so a live order needs them all
const missingFields = (vendor, stage) => ['business_name', 'phone', 'email', 'address', 'city', 'state', 'pincode',
  ...(stage === 'init' ? ['gst_number', 'pan_number'] : [])].filter(f => !vendor[f])
  .concat(/^-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?$/.test(vendor.gps || '') ? [] : ['gps']);

const itemError = (code, ids) => makeError(code, JSON.stringify(ids.map(id => ({ item_id: String(id), error: code.code }))));

// The vendor and items of an order, from our own database → { vendor, lines } or { vendor, error }
const checkOrder = async (tenantId, order) => {
  // A store not switched on for ONDC (tenants.ondc_live) takes no new orders
  const [[row]] = await pool.query(`SELECT v.* FROM vendors v JOIN tenants t ON t.id = v.tenant_id AND t.ondc_live = 1
    WHERE v.tenant_id = ? AND v.external_vendor_id = ?`, [tenantId, String(order.provider?.id ?? '')]);
  const vendor = liveVendor(row) || null;
  if (vendor?.status !== 'active' || vendor.validation_status === 'excluded') return { vendor, error: makeError(SELLER.PROVIDER_NOT_FOUND) };

  // We deliver ourselves: no Buyer-Delivery or Self-Pickup (their certified messages have sample weights and times)
  if (order.fulfillments?.some(f => (f.type || 'Delivery') !== 'Delivery')) return { vendor, error: makeError(SELLER.FEATURE_NOT_SUPPORTED) };

  const lines = (order.items || []).map(i => ({ id: String(i.id), qty: i.quantity?.count, ...fromItemId(i.id) }));
  const [products] = await pool.query(
    `SELECT p.external_product_id AS id, p.name, v.external_variant_id AS variant FROM products p
     LEFT JOIN product_variants v ON v.product_id = p.id AND v.is_active = 1
     WHERE p.tenant_id = ? AND p.vendor_id = ? AND p.is_active = 1 AND p.deleted_at IS NULL
       AND NOT (p.validation_status <=> 'excluded') AND p.external_product_id IN (?)`,
    [tenantId, vendor.id, ['', ...lines.map(l => `P${l.product_id}`)]]);
  const names = new Map(products.map(p => [p.variant ? `${p.id}-V${p.variant}` : p.id, p.name]));
  const unknown = lines.filter(l => !names.has(l.id));
  if (!lines.length || unknown.length) return { vendor, error: itemError(SELLER.ITEM_NOT_FOUND, unknown.map(l => l.id)) };
  if (!lines.every(l => Number.isInteger(l.qty) && l.qty > 0)) return { vendor, error: makeError(SELLER.INVALID_REQUEST, 'Invalid item quantity') };
  return { vendor, lines: lines.map(l => ({ ...l, name: names.get(l.id) })) };
};
const cottkartItems = lines => lines.map(({ product_id, variant_id, qty }) => ({ product_id, variant_id, qty }));
const paymentType = order => (order.payment?.type === 'ON-FULFILLMENT' ? 'cod' : 'prepaid');

const paise = (value, name) => {
  const n = value === null || value === undefined ? NaN : Number(value);
  if (!(n >= 0)) throw new Error(`CottKart quote: ${name} is ${value}`);
  return Math.round(n * 100);
};
const inr = amount => ({ currency: 'INR', value: (amount / 100).toFixed(2) });

// B1's answer in the certified breakup shape → { quote, short: [item ids] }. Throws when the answer doesn't add up.
const toOndcQuote = (answer, lines, fulfillmentId) => {
  const breakup = [];
  const short = [];
  for (const line of lines) {
    const found = answer.items?.find(i => String(i.product_id) === line.product_id && String(i.variant_id ?? '') === String(line.variant_id ?? ''));
    if (!found || !(found.available_qty >= 0)) throw new Error(`CottKart quote: no stock figure for ${line.id}`);
    const count = Math.min(found.available_qty, line.qty);
    const unit = paise(found.unit_price, `price of ${line.id}`);
    const stock = { count: count < line.qty ? String(count) : '99' };
    if (count < line.qty) short.push(line.id);
    breakup.push({
      title: line.name, '@ondc/org/item_id': line.id, '@ondc/org/item_quantity': { count }, '@ondc/org/title_type': 'item',
      price: inr(unit * count), item: { quantity: { available: stock, maximum: stock }, price: inr(unit) },
    });
    // Prices include GST, so the item tax line is always 0 (plan Q10)
    breakup.push({ title: 'Tax', '@ondc/org/item_id': line.id, '@ondc/org/title_type': 'tax', price: inr(0) });
  }
  if (answer.serviceable) {
    const charge = (title, type, value, extra = {}) =>
      breakup.push({ title, '@ondc/org/item_id': fulfillmentId, '@ondc/org/title_type': type, price: inr(paise(value, title)), ...extra });
    charge('Delivery charges', 'delivery', answer.delivery_charge);
    charge('Tax', 'tax', answer.delivery_tax, { item: { tags: [{ code: 'quote', list: [{ code: 'type', value: 'fulfillment' }] }] } });
    charge('Packing charges', 'packing', answer.packing_charge);
    charge('Convenience Fee', 'misc', answer.convenience_fee);
  }
  const total = breakup.reduce((sum, b) => sum + Math.round(b.price.value * 100), 0);
  if (answer.serviceable && !short.length && total !== paise(answer.total, 'total')) {
    throw new Error(`CottKart quote: total ${answer.total} is not the sum of its lines ${total / 100}`);
  }
  const minutes = Math.floor((toMillis(answer.valid_until) - Date.now()) / 60000);
  if (Number.isNaN(minutes)) throw new Error('CottKart quote: no valid_until');
  return { quote: { price: inr(total), breakup, ttl: `PT${Math.max(1, minutes)}M` }, short };
};

// item id → { count, unit price } of a quote
const itemLines = quote => new Map(quote.breakup.filter(b => b['@ondc/org/title_type'] === 'item')
  .map(b => [b['@ondc/org/item_id'], { count: b['@ondc/org/item_quantity']?.count, unit: Number(b.item?.price?.value) }]));
const sameCart = (a, b) => a.size === b.size && [...a].every(([id, line]) => b.get(id)?.count === line.count);
// Another cart has another total; then only the unit prices must be the same
const priceChanged = (before, now) => {
  const [a, b] = [itemLines(before), itemLines(now)];
  if ([...b].some(([id, line]) => a.has(id) && a.get(id).unit !== line.unit)) return true;
  return sameCart(a, b) && Number(before.price.value) !== Number(now.price.value);
};

const namesFee = payment => ![undefined, null, ''].includes(payment?.[FEE_AMOUNT]);
// The finder fee the buyer app asks for, or the tenant's default when it names none.
// → { type, amount (as sent), percent, rupees }, or null when it is above the limit or not a number
const finderFee = (payment, config, total) => {
  const named = namesFee(payment);
  const type = (named && payment[FEE_TYPE]) || 'percent';
  const amount = named ? String(payment[FEE_AMOUNT]) : String(Number(config.finder_fee_default));
  const exact = type === 'percent' ? Number(amount) : type === 'amount' ? (Number(amount) / total) * 100 : NaN;
  const percent = Number(exact.toFixed(4)); // 7.20 of 240 is 3%, not 3.0000000000000004
  if (!(percent >= 0 && percent <= Number(config.finder_fee_max))) return null;
  return { type, amount, percent, rupees: Number(((percent * total) / 100).toFixed(2)) };
};
// /search names no total, so a fee in rupees can only be checked from /select on
const searchFeeAccepted = (payment, config) =>
  !namesFee(payment) || payment[FEE_TYPE] === 'amount' || finderFee(payment, config, 1) !== null;
// What we do accept, for the refusal of a /search (contract: ack.tags bpp_terms)
const feeLimitTags = configs => [{ code: 'bpp_terms', list: [
  { code: 'finder_fee_type', value: 'percent' },
  { code: 'finder_fee_amount_min', value: '0' },
  { code: 'finder_fee_amount_max', value: String(Math.max(...configs.map(c => Number(c.finder_fee_max)))) },
] }];
const feeFields = fee => ({ [FEE_TYPE]: fee.type, [FEE_AMOUNT]: fee.amount });

// Throws when the bank account is missing: never send a settlement account we don't have
const settlementDetails = config => {
  if (!config?.settlement_bank_json_enc) throw new Error('no settlement bank account is set for this tenant');
  const bank = JSON.parse(decrypt(config.settlement_bank_json_enc));
  for (const f of ['beneficiary_name', 'account_no', 'ifsc', 'bank_name', 'branch_name']) if (!bank[f]) throw new Error(`settlement bank account: ${f} is missing`);
  return [{
    settlement_counterparty: 'seller-app', settlement_phase: 'sale-amount', settlement_type: 'neft',
    beneficiary_name: bank.beneficiary_name, settlement_bank_account_no: bank.account_no,
    settlement_ifsc_code: bank.ifsc, bank_name: bank.bank_name, branch_name: bank.branch_name,
  }];
};

// Puts CottKart's delivery time and the vendor's packing time in a fulfillment made by the certified builder
const setTimes = (fulfillment, { minutes, prep }) => {
  const at = m => new Date(Date.now() + m * 60000).toISOString();
  if (fulfillment.start) delete fulfillment.start.instructions; // sample text and picture
  if (!minutes) return; // local fallback quote: CottKart gave no time
  fulfillment['@ondc/org/TAT'] = `PT${minutes}M`;
  if (fulfillment.start) fulfillment.start.time = { range: { start: at(0), end: at(prep) }, timestamp: at(0) };
  if (fulfillment.end) fulfillment.end.time = { range: { start: at(prep), end: at(minutes) }, timestamp: at(minutes) };
};

const quoteKey = (tenantId, context, order, stage) => [tenantId, context.bap_id, context.transaction_id, String(order.provider?.id), stage];
const loadQuote = async (tenantId, context, order, stage) => {
  const [[row]] = await pool.query(
    'SELECT * FROM ondc_quotes WHERE tenant_id = ? AND bap_id = ? AND transaction_id = ? AND provider_id = ? AND stage = ?',
    quoteKey(tenantId, context, order, stage));
  return row || null;
};
const saveQuote = (tenantId, context, order, stage, { quoteId, quote, terms = null }) => pool.query(
  `INSERT INTO ondc_quotes (tenant_id, bap_id, transaction_id, provider_id, stage, quote_id, quote, terms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
   ON DUPLICATE KEY UPDATE quote_id = VALUES(quote_id), quote = VALUES(quote), terms = VALUES(terms), updated_at = NOW()`,
  [...quoteKey(tenantId, context, order, stage), quoteId, JSON.stringify(quote), terms && JSON.stringify(terms)]);

// What CottKart would charge → { quote, short, serviceable, quoteId, minutes }, or { error }
const askCottkart = async (tenantId, order, vendor, lines) => {
  const fulfillment = order.fulfillments?.[0];
  const to = fulfillment?.end?.location;
  let answer;
  try {
    const client = await cottkartClient(tenantId);
    answer = await client.call('B1', { body: {
      ondc_transaction_id: order.transactionId, vendor_id: vendor.external_vendor_id, items: cottkartItems(lines),
      delivery: { pincode: to?.address?.area_code ?? null, gps: to?.gps ?? null }, payment_type: paymentType(order),
    } });
    if (typeof answer.serviceable !== 'boolean') throw new Error('CottKart quote: no serviceable');
    if (answer.serviceable && !(answer.eta_minutes > 0)) throw new Error('CottKart quote: no eta_minutes');
    return { ...toOndcQuote(answer, lines, fulfillment?.id || 'f1'), serviceable: answer.serviceable,
      quoteId: answer.quote_id, minutes: answer.serviceable ? answer.eta_minutes + (vendor.prep_time_minutes || 0) : null };
  } catch (e) {
    if (answer?.serviceable === false) return { error: makeError(SELLER.DROPOFF_NOT_SERVICEABLE) }; // it needs no prices then
    logger.error(`quote failed for tenant ${tenantId}, transaction ${order.transactionId}: ${e.message}`);
    if (e.code !== 'TIMEOUT' || process.env.QUOTE_FALLBACK_LOCAL !== 'true') return { error: toOndcError(e) };
    const local = await buildQuote(order.items, tenantId, vendor.id);
    if (local.unknownItems.length) return { error: toOndcError(e) };
    return { quote: local.quote, short: local.outOfStockItems, serviceable: true, quoteId: null, minutes: null };
  }
};

// Vendor and quote for a live /select or /init (stage), or { error } to send back.
// live: what the handlers put in the certified message in place of the sample values.
const quoteLiveOrder = (context, tenantId, order, stage) => makeQuote(context, tenantId, order, stage).catch(e => {
  logger.error(`/${stage} failed for tenant ${tenantId}, transaction ${context.transaction_id}: ${e.message}`);
  return { error: makeError(SELLER.INTERNAL_ERROR) };
});
const makeQuote = async (context, tenantId, order, stage) => {
  const checked = await checkOrder(tenantId, order);
  if (checked.error) return checked;
  const { vendor, lines } = checked;
  const missing = missingFields(vendor, stage);
  if (missing.length) {
    logger.error(`vendor ${vendor.id} of tenant ${tenantId} can't sell: ${missing.join(', ')} missing`);
    return { vendor, error: makeError(SELLER.MERCHANT_UNAVAILABLE) };
  }
  const config = stage === 'init' ? await sellerConfig(tenantId) : null;
  const bank = config && settlementDetails(config);

  const asked = await askCottkart(tenantId, { ...order, transactionId: context.transaction_id }, vendor, lines);
  if (asked.error) return { vendor, error: asked.error };
  const { quote, short, serviceable, quoteId, minutes } = asked;
  const error = !serviceable ? makeError(SELLER.DROPOFF_NOT_SERVICEABLE)
    : short.length ? itemError(SELLER.ITEM_QTY_UNAVAILABLE, short) : null;
  const times = { minutes, prep: vendor.prep_time_minutes || 0 };
  const live = { error, state: serviceable ? 'Serviceable' : 'Non-serviceable', tat: minutes && `PT${minutes}M`, setTimes: f => setTimes(f, times) };

  if (stage === 'select') {
    if (!error) await saveQuote(tenantId, context, order, stage, { quoteId, quote });
    return { vendor, quote, outOfStockItems: [], live };
  }
  if (error) return { vendor, error };
  const selected = await loadQuote(tenantId, context, order, 'select');
  if (selected && priceChanged(selected.quote, quote)) return { vendor, error: makeError(SELLER.QUOTE_CHANGED) };
  const fee = finderFee(order.payment, config, Number(quote.price.value));
  if (!fee) return { vendor, error: makeError(SELLER.FINDER_FEE_NOT_ACCEPTABLE) };
  // The buyer app collects the money (docs/WORKER_BRIEF.md)
  live.payment = { type: order.payment?.type || 'ON-ORDER', collected_by: order.payment?.collected_by || 'BAP',
    ...feeFields(fee), '@ondc/org/settlement_details': bank };
  await saveQuote(tenantId, context, order, stage, { quoteId, quote, terms: { fee: feeFields(fee), ...times } });
  return { vendor, quote, live };
};

// Is this /confirm what we agreed at /init? → { vendor, lines, agreed, fee, bank } or { error }
const checkConfirm = async (context, tenantId, order) => {
  const checked = await checkOrder(tenantId, order);
  if (checked.error) return checked;
  const missing = missingFields(checked.vendor, 'init');
  if (missing.length) {
    logger.error(`vendor ${checked.vendor.id} of tenant ${tenantId} can't sell: ${missing.join(', ')} missing`);
    return { error: makeError(SELLER.MERCHANT_UNAVAILABLE) };
  }
  const agreed = await loadQuote(tenantId, context, order, 'init');
  const refuse = why => ({ error: makeError(SELLER.ORDER_VALIDATION_FAILURE, why) });
  if (!agreed) return refuse('No /init for this order');
  if (!sameCart(itemLines(agreed.quote), new Map(checked.lines.map(l => [l.id, { count: l.qty }])))) return refuse('Items differ from /on_init');
  if (Number(order.quote?.price?.value) !== Number(agreed.quote.price.value)) return refuse('Quote differs from /on_init');
  const config = await sellerConfig(tenantId);
  const fee = finderFee(namesFee(order.payment) ? order.payment : agreed.terms.fee, config, Number(agreed.quote.price.value));
  if (!fee) return { error: makeError(SELLER.FINDER_FEE_NOT_ACCEPTABLE) };
  return { ...checked, agreed, fee, feeFields: feeFields(fee), bank: settlementDetails(config) };
};

module.exports = { quoteLiveOrder, checkConfirm, liveVendor, sellerConfig, setTimes, cottkartItems, paymentType, toMillis, searchFeeAccepted, feeLimitTags };
