// What may be sold on ONDC (docs/CONNECTOR_TASK_PLAN.md §8.2). Takes rows as stored in the database.
// Used when syncing (stored in validation_status / validation_errors) and again when a catalog is built.
const has = v => v !== null && v !== undefined && String(v).trim() !== '';
const DAY_MS = 24 * 60 * 60 * 1000;
const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const REFUSED_GST = [12, 28]; // dropped in September 2025
// shortcut: every other category counts as packaged food, so a non-food grocery item is left out.
// Add its category here when CottKart sells one.
const NOT_PACKAGED = new Set(['Fruits and Vegetables']);

// ─── Stored values as ONDC writes them. The catalog uses the same functions, so what passes here can be built there. ───

const UNITS = {
  g: 'gram', gm: 'gram', gms: 'gram', gram: 'gram', grams: 'gram',
  kg: 'kilogram', kgs: 'kilogram', kilogram: 'kilogram', kilograms: 'kilogram', tonne: 'tonne',
  ml: 'millilitre', millilitre: 'millilitre', milliliter: 'millilitre',
  l: 'litre', ltr: 'litre', litre: 'litre', liter: 'litre', litres: 'litre',
  unit: 'unit', units: 'unit', pc: 'unit', pcs: 'unit', piece: 'unit', pieces: 'unit', dozen: 'dozen',
};
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

const measureOf = (p, variant) => {
  const own = variant?.attributes?.weight || variant?.attributes?.volume // "500 g"
    || (Number(variant?.weight_grams) > 0 ? `${Number(variant.weight_grams)} g` : null);
  const [, value, unit] = own
    ? /^\s*([\d.]+)\s*([a-z]+)\s*$/i.exec(own) || []
    : [null, p.net_quantity_value, p.net_quantity_unit];
  const code = UNITS[String(unit || '').trim().toLowerCase()];
  return code && Number(value) > 0 ? { unit: code, value: String(Number(value)) } : null;
};

const countryOf = name => (/^(in|india)$/i.test(name) ? 'IND' : /^[A-Z]{3}$/.test(name) ? name : null);

// store_hours [{ day, open, close }]: day 1-7 from Monday or its name, times HH:MM
const readHours = vendor => {
  const time = t => String(t).split(':').slice(0, 2).join('').padStart(4, '0');
  const hours = (vendor.store_hours || []).filter(h => h.open && h.close).map(h => ({
    day:   Number(h.day) || DAYS.indexOf(String(h.day).slice(0, 3).toLowerCase()) + 1,
    open:  time(h.open),
    close: ['0000', '2400'].includes(time(h.close)) ? '2359' : time(h.close),
  }));
  const valid = h => h.day >= 1 && h.day <= 7 && [h.open, h.close].every(t => /^([01]\d|2[0-3])[0-5]\d$/.test(t)) && h.close > h.open;
  if (!hours.length || !hours.every(valid)) throw new Error('store hours missing or unreadable');
  return hours.sort((a, b) => a.open.localeCompare(b.open) || a.close.localeCompare(b.close) || a.day - b.day);
};

const readable = vendor => { try { return !!readHours(vendor); } catch { return false; } };

const result = rules => {
  const errors = rules.filter(([ok]) => !ok).map(([, message]) => message);
  return { ok: !errors.length, errors };
};

const validServiceability = s => s?.type === 'pan_india' || (s?.type === 'radius' && Number(s.radius_km) > 0)
  || (s?.type === 'pincode' && Array.isArray(s.pincodes) && s.pincodes.length > 0 && s.pincodes.every(p => /^[1-9]\d{5}$/.test(p)));

const validateVendor = v => result([
  [v.status === 'active', 'vendor is not active'],
  [v.kyc_status === 'verified', 'KYC is not verified'],
  [v.pan_verified, 'PAN is not verified'],
  [/^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]{3}$/.test(v.gstin || ''), 'GSTIN is missing or not valid'],
  [v.bank_verified, 'bank account is not verified'],
  [has(v.address_line1) && has(v.city) && has(v.state), 'address is incomplete'],
  [/^[1-9]\d{5}$/.test(v.pincode || ''), 'pincode is not 6 digits'],
  [has(v.latitude) && has(v.longitude) && v.latitude >= 6 && v.latitude <= 38 && v.longitude >= 68 && v.longitude <= 98, 'GPS is missing or outside India'],
  [has(v.support_phone) && has(v.support_email), 'support phone or email is missing'],
  [v.ondc_opt_in, 'vendor has not opted in to ONDC'],
  [v.ondc_terms_accepted_at, 'ONDC terms are not accepted'],
  [/^\d{14}$/.test(v.fssai_number || ''), 'FSSAI number is not 14 digits'],
  // the licence is still good on its last day
  [v.fssai_valid_to && new Date(v.fssai_valid_to).getTime() + DAY_MS > Date.now(), 'FSSAI licence has expired or has no expiry date'],
  [v.fssai_doc_verified, 'FSSAI document is not verified'],
  [Array.isArray(v.store_hours) && v.store_hours.length > 0 && v.store_hours.every(h => has(h?.day) && TIME.test(h.open) && TIME.test(h.close)) && readable(v),
    'store hours are missing or not valid (closing after midnight is not possible)'],
  [validServiceability(v.serviceability), 'serviceability is missing or not valid'],
  [has(v.prep_time_minutes) && v.prep_time_minutes >= 0 && v.prep_time_minutes <= 24 * 60, 'preparation time is missing or over 24 hours'],
]);

// category: the category_map row of the product. variant: a product_variants row, for an item that is one.
const validateItem = (p, vendor, { variant = null, category = null } = {}) => {
  const { price, mrp, stock } = variant || p;
  const images = variant?.images?.length ? variant.images : p.images;
  const food = p.food || {};
  const packaged = !NOT_PACKAGED.has(p.ondc_category);
  return result([
    [vendor && validateVendor(vendor).ok, 'vendor cannot sell on ONDC'],
    [p.is_active && !p.deleted_at && (!variant || variant.is_active), 'item is not on sale'],
    [category?.is_active && category.ondc_domain === 'RET10', 'category is not mapped to RET10'],
    [has(p.name), 'name is missing'],
    [Array.isArray(images) && images.some(url => /^https:\/\/\S+$/.test(url)), 'no https image'],
    [has(p.ondc_category), 'ONDC category is missing'],
    [/^\d{4,8}$/.test(p.hsn_code || ''), 'HSN code is not 4 to 8 digits'],
    // 0 is CottKart's default for "never filled in", so it counts as missing
    [Number(p.gst_rate) > 0 && !REFUSED_GST.includes(Number(p.gst_rate)), 'GST rate is missing or no longer in use'],
    [Number(price) > 0, 'price is missing'],
    [has(mrp) && Number(mrp) >= Number(price), 'MRP is missing or below the price'],
    [measureOf(p, variant), 'net quantity or unit is missing or not known to ONDC'],
    [has(p.time_to_ship), 'time to ship is missing'],
    [!p.is_returnable || has(p.return_window), 'return window is missing'],
    [has(stock) && Number(stock) >= 0, 'stock is missing or negative'],
    [has(food.country_of_origin) && countryOf(food.country_of_origin), 'country of origin is missing or not a 3-letter code'],
    [has(p.is_veg), 'veg / non-veg is missing'],
    [!packaged || (has(food.manufacturer_name) && has(food.manufacturer_address)), 'manufacturer name or address is missing'],
    [!packaged || has(food.ingredients), 'ingredients are missing'],
    [!packaged || has(food.nutritional_info), 'nutritional info is missing'],
    [!packaged || has(food.best_before) || has(food.shelf_life), 'best before / shelf life is missing'],
  ]);
};

module.exports = { validateVendor, validateItem, measureOf, countryOf, readHours };
