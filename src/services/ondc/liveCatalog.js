// The catalog for real buyer apps, from synced CottKart data only: whatever is missing or not
// validated is left out, never filled in. Certification keeps buildCatalog in ondc.controller.js.
const { pool } = require('../../config/database');
const logger = require('../../utils/logger');
const { toItemId, fromItemId } = require('../cottkart/itemId');
const { sendCallback } = require('./order.service');

const validator = require('./catalogValidator');
const { measureOf, countryOf, readHours } = validator;

const cityFilter = city => (city && city !== '*' ? city : null);

const contactOf = vendor => ({
  phone: (vendor.support_phone || vendor.phone || '').replace(/^\+91/, ''),
  email: vendor.support_email || vendor.email || '',
});

const imagesOf = row => (Array.isArray(row?.images) ? row.images : [])
  .map(i => (typeof i === 'string' ? i : i?.url)).filter(url => /^https:\/\//.test(url || ''));

// One ONDC item. Throws when something a buyer must see is missing. `removed` builds the record that
// takes an item away (disable, stock 0): it carries what is known, because the gap may be why it goes.
const buildItem = (p, vendor, variant, category, removed = false) => {
  const must = (value, what) => {
    if (!value && !removed) throw new Error(`${what} missing`);
    return value || undefined;
  };
  const id = variant ? toItemId(fromItemId(p.external_product_id).product_id, variant.external_variant_id) : p.external_product_id;
  const sold = variant || p;
  const food = p.food || {};
  const ownImages = imagesOf(variant);
  const images = ownImages.length ? ownImages : imagesOf(p);
  const measure = must(measureOf(p, variant), 'net quantity');
  const count = !removed && sold.stock > 0 ? '99' : '0';
  const country = food.country_of_origin && must(countryOf(food.country_of_origin), 'country of origin code');
  const { phone, email } = contactOf(vendor);

  return {
    id,
    time: {
      label:     removed ? 'disable' : 'enable',
      timestamp: new Date(Math.max(p.updated_at, variant?.updated_at || 0)).toISOString(),
    },
    descriptor: {
      name:       p.name,
      symbol:     must(images[0], 'image'),
      code:       `5:${id}`,
      short_desc: p.short_description || p.name,
      long_desc:  p.description || p.name,
      images,
    },
    price: {
      currency:      p.currency || 'INR',
      value:         must(sold.price, 'price'),
      maximum_value: must(sold.mrp, 'MRP'),
    },
    quantity: {
      unitized:  measure && { measure },
      available: { count },
      maximum:   { count },
    },
    category_id:    must(category?.ondc_category || p.ondc_category, 'category'),
    fulfillment_id: 'f1',
    location_id:    'l1',
    '@ondc/org/returnable':           Boolean(p.is_returnable),
    '@ondc/org/cancellable':          Boolean(p.is_cancellable),
    '@ondc/org/return_window':        p.is_returnable ? must(p.return_window, 'return window') : 'P0D',
    '@ondc/org/seller_pickup_return': false,
    '@ondc/org/time_to_ship':         must(p.time_to_ship, 'time to ship'),
    '@ondc/org/available_on_cod':     Boolean(p.available_on_cod),
    '@ondc/org/contact_details_consumer_care': must(phone && email, 'contact')
      && [(vendor.support_name || vendor.business_name).replace(/,/g, ' '), email, phone].join(','),
    '@ondc/org/statutory_reqs_packaged_commodities': food.manufacturer_name && food.manufacturer_address ? {
      manufacturer_or_packer_name:                 food.manufacturer_name,
      manufacturer_or_packer_address:              food.manufacturer_address,
      common_or_generic_name_of_commodity:         p.name,
      net_quantity_or_measure_of_commodity_in_pkg: measure && `${measure.value} ${measure.unit}`,
    } : undefined,
    '@ondc/org/statutory_reqs_prepackaged_food': food.nutritional_info || food.ingredients ? {
      nutritional_info:       food.nutritional_info || undefined,
      additives_info:         food.additives_info || undefined,
      ingredients_info:       food.ingredients || undefined,
      // The seller's own licence. CottKart doesn't give the brand owner's, so that field stays out.
      other_FSSAI_license_no: vendor.fssai_number || undefined,
    } : undefined,
    parent_item_id: variant ? p.external_product_id : undefined,
    tags: [
      ...(country ? [{ code: 'origin', list: [{ code: 'country', value: country }] }] : []),
      ...(p.is_veg === null ? [] : [{ code: 'veg_nonveg', list: [{ code: p.is_veg ? 'veg' : 'non_veg', value: 'yes' }] }]),
      ...(variant?.attributes?.pack_type ? [{ code: 'attribute', list: [{ code: 'pack_type', value: String(variant.attributes.pack_type) }] }] : []),
    ],
  };
};

const isListable = vendor => {
  if (vendor.status !== 'active' || vendor.validation_status !== 'ok') return false;
  const { ok, errors } = validator.validateVendor(vendor);
  if (!ok) logger.warn(`Vendor ${vendor.external_vendor_id} left out of the catalog: ${errors.join('; ')}`, { tenant_id: vendor.tenant_id });
  return ok;
};

// The item as it may be sold now, or null
const sellableItem = (p, vendor, variant, category) => {
  if (!p.is_active || p.deleted_at || p.validation_status !== 'ok' || (variant && !variant.is_active)) return null;
  try {
    const { ok, errors } = validator.validateItem(p, vendor, { variant, category });
    if (!ok) throw new Error(errors.join('; '));
    return buildItem(p, vendor, variant, category);
  } catch (e) {
    logger.warn(`Item ${p.external_product_id}${variant ? `-V${variant.external_variant_id}` : ''} left out of the catalog: ${e.message}`, { tenant_id: p.tenant_id });
    return null;
  }
};

const loadCategories = async tenantId => {
  const [rows] = await pool.query('SELECT * FROM category_map WHERE tenant_id = ? AND is_active = 1', [tenantId]);
  return new Map(rows.map(c => [c.cottkart_category_id, c]));
};

const variantGroup = (p, variants) => {
  const has = key => variants.some(v => v.attributes?.[key]);
  const attrs = [
    ...(has('weight') || has('volume') || !has('pack_type') ? ['item.quantity.unitized.measure'] : []),
    ...(has('pack_type') ? ['item.tags.attribute.pack_type'] : []),
  ];
  return {
    id: p.external_product_id,
    descriptor: { name: p.name },
    tags: [
      { code: 'type', list: [{ code: 'type', value: 'variant_group' }] },
      ...attrs.map((name, i) => ({ code: 'attr', list: [{ code: 'name', value: name }, { code: 'seq', value: String(i + 1) }] })),
    ],
  };
};

// Days in a row with the same hours share one tag
const timingTags = (type, hours) => {
  const runs = [];
  for (const { day, open, close } of hours) {
    const last = runs.at(-1);
    if (last && last.open === open && last.close === close && last.to === day - 1) last.to = day;
    else runs.push({ from: day, to: day, open, close });
  }
  return runs.map(r => ({
    code: 'timing',
    list: [
      { code: 'type',      value: type },
      { code: 'location',  value: 'l1' },
      { code: 'day_from',  value: String(r.from) },
      { code: 'day_to',    value: String(r.to) },
      { code: 'time_from', value: r.open },
      { code: 'time_to',   value: r.close },
    ],
  }));
};

// ONDC serviceability types: 10 radius, 11 pincodes, 12 the whole country
const serviceArea = vendor => {
  const { type, radius_km, pincodes } = vendor.serviceability || {};
  if (type === 'radius' && Number(radius_km) > 0) return { type: '10', val: String(radius_km), unit: 'km' };
  if (type === 'pincode' && pincodes?.length) return { type: '11', val: pincodes.join(','), unit: 'pincode' };
  if (/^pan.?india$/i.test(type || '')) return { type: '12', val: 'IND', unit: 'country' };
  throw new Error('serviceability missing or unreadable');
};

const buildProvider = (vendor, items, categories) => {
  const now = new Date().toISOString();
  const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10); // India
  const hours = readHours(vendor);
  const area = serviceArea(vendor);
  const address = {
    locality:  vendor.locality || vendor.address_line1 || vendor.address,
    street:    vendor.address_line1 || vendor.address,
    city:      vendor.city,
    state:     vendor.state,
    country:   'IND',
    area_code: vendor.pincode,
  };
  if (!vendor.latitude || !vendor.longitude || !Object.values(address).every(Boolean)) throw new Error('location missing');
  const gps = `${vendor.latitude},${vendor.longitude}`;

  return {
    id: vendor.external_vendor_id,
    time: { label: 'enable', timestamp: now },
    descriptor: {
      name:       vendor.business_name,
      symbol:     vendor.logo_url || undefined,
      short_desc: vendor.business_name,
      long_desc:  vendor.business_name,
      images:     vendor.logo_url ? [vendor.logo_url] : [],
    },
    ttl: 'P1D',
    '@ondc/org/fssai_license_no': vendor.fssai_number || undefined,
    locations: [{
      id: 'l1',
      gps,
      address,
      time: {
        label:     'enable',
        timestamp: now,
        days:      [...new Set(hours.map(h => h.day))].sort().join(','),
        schedule:  { holidays: (vendor.holidays || []).map(d => String(d).slice(0, 10)).filter(d => d >= today) },
        // The widest hours of the week; the timing tags have them per day
        range:     { start: hours[0].open, end: hours.map(h => h.close).sort().at(-1) },
      },
      ...(area.type === '10' ? { circle: { gps, radius: { unit: 'km', value: area.val } } } : {}),
    }],
    offers: [],
    categories,
    items,
    fulfillments: [{ id: 'f1', type: 'Delivery', contact: contactOf(vendor) }],
    tags: [
      ...[...new Set(items.map(i => i.category_id))].map(category => ({
        code: 'serviceability',
        list: [
          { code: 'location', value: 'l1' },
          { code: 'category', value: category },
          { code: 'type',     value: area.type },
          { code: 'val',      value: area.val },
          { code: 'unit',     value: area.unit },
        ],
      })),
      ...timingTags('Order', hours),
      ...timingTags('Delivery', hours),
    ],
  };
};

// Remembers what buyer apps have seen: only that can be disabled later. updated_at stays, it means "changed in CottKart".
const markListed = async (vendorId, productIds) => {
  await pool.query('UPDATE vendors SET ondc_registered_at = NOW(), updated_at = updated_at WHERE id = ? AND ondc_registered_at IS NULL', [vendorId]);
  await pool.query('UPDATE products SET ondc_synced_at = NOW(), updated_at = updated_at WHERE id IN (?) AND ondc_synced_at IS NULL', [productIds]);
};

// The vendor's provider record, or null when there is nothing to sell
const loadProvider = async (vendor, categoryMap) => {
  const [products] = await pool.query(
    `SELECT * FROM products WHERE tenant_id = ? AND vendor_id = ? AND is_active = 1 AND deleted_at IS NULL
     AND validation_status = 'ok' ORDER BY id`,
    [vendor.tenant_id, vendor.id]
  );
  const [variants] = await pool.query(
    `SELECT pv.* FROM product_variants pv JOIN products p ON p.id = pv.product_id
     WHERE p.tenant_id = ? AND p.vendor_id = ? AND pv.is_active = 1 ORDER BY pv.id`,
    [vendor.tenant_id, vendor.id]
  );
  const variantsOf = Map.groupBy(variants, v => v.product_id);

  const items = [], groups = [], productIds = [];
  for (const p of products) {
    const own = variantsOf.get(p.id);
    const category = categoryMap.get(String(p.category_id)) || null;
    const built = (own || [null]).map(v => sellableItem(p, vendor, v, category)).filter(Boolean);
    if (!built.length) continue;
    items.push(...built);
    productIds.push(p.id);
    if (own) groups.push(variantGroup(p, own));
  }
  if (!items.length) return null;
  const provider = buildProvider(vendor, items, groups);
  await markListed(vendor.id, productIds);
  return provider;
};

// Answers a live /search: one on_search per provider, with all its items. A buyer app replaces its
// stored items with what it gets, so a shorter list would take products off sale.
const sendFullCatalog = async (tenant, context) => {
  const city = cityFilter(context.city);
  const [vendors] = await pool.query(
    `SELECT * FROM vendors WHERE tenant_id = ? AND status = 'active' AND validation_status = 'ok'
     AND (? IS NULL OR std_city_code = ? OR serviceability->>'$.type' = 'pan_india') ORDER BY id`,
    [tenant.id, city, city]
  );
  const categoryMap = await loadCategories(tenant.id);
  for (const vendor of vendors.filter(isListable)) {
    let provider;
    try {
      provider = await loadProvider(vendor, categoryMap);
    } catch (e) {
      logger.error(`Vendor ${vendor.external_vendor_id} left out of on_search: ${e.message}`, { tenant_id: tenant.id });
    }
    if (!provider) continue;
    const answer = await sendCallback(context.bap_uri, 'on_search', context, {
      catalog: {
        'bpp/descriptor': {
          name:       tenant.name,
          short_desc: tenant.name,
          long_desc:  tenant.name,
          tags: [{ code: 'bpp_terms', list: [{ code: 'np_type', value: 'MSN' }] }],
        },
        'bpp/providers':    [provider],
        'bpp/fulfillments': [{ id: 'f1', type: 'Delivery' }],
      },
    }, tenant, 3, { 'X-ONDC-Search-Response': 'full' });
    if (answer.httpStatus === null) {
      logger.error(`on_search stopped at vendor ${vendor.external_vendor_id}: ${context.bap_id} does not answer`, { tenant_id: tenant.id, txn: context.transaction_id });
      return;
    }
  }
};

module.exports = { sendFullCatalog, buildItem, sellableItem, isListable, loadCategories, markListed, cityFilter };
