// The only writer of CottKart vendors, products and stock: the sync jobs and the W1-W4 webhooks both end here.
// Every write is guarded by CottKart's own time, so an older answer or event never replaces newer data.
// products.updated_at moves only when the product itself changed; the incremental push depends on that.
const { pool } = require('../../config/database');
const { toItemId } = require('./itemId');
const { validateVendor, validateItem } = require('../ondc/catalogValidator');

// CottKart sends unix seconds (ISO text also works). Whole seconds, like the DATETIME columns.
const toTime = value => {
  const ms = value instanceof Date ? value.getTime() : /^\d+$/.test(String(value)) ? value * 1000 : Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`not a time: ${value}`);
  return new Date(Math.floor(ms / 1000) * 1000);
};
const flag = v => (v === null || v === undefined ? null : Number(v === true || Number(v) === 1));
const json = v => (v === null || v === undefined ? null : JSON.stringify(v));
// Oversold (below zero) means none left
const toStock = v => Math.max(0, Math.trunc(Number(v) || 0));

const inTransaction = async work => {
  for (let attempt = 1; ; attempt++) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const answer = await work(conn);
      await conn.commit();
      return answer;
    } catch (e) {
      await conn.rollback().catch(() => {});
      if (e.code !== 'ER_LOCK_DEADLOCK' || attempt === 3) throw e;
    } finally {
      conn.release();
    }
  }
};

const findVendor = async (conn, tenantId, vendorId, lock = '') => {
  const [[row]] = await conn.query(`SELECT * FROM vendors WHERE tenant_id = ? AND external_vendor_id = ? ${lock}`, [tenantId, String(vendorId)]);
  return row;
};

// City code from the pincode, for vendors that don't have one. Without it a city search skips the vendor.
const backfillCityCodes = (conn = pool, vendorRowId = null) => conn.query(`
  UPDATE vendors SET std_city_code = CASE
    WHEN pincode LIKE '6%'                              THEN 'std:044'
    WHEN pincode LIKE '56%' OR pincode LIKE '57%'
      OR pincode LIKE '58%'                            THEN 'std:080'
    WHEN pincode LIKE '4%'                             THEN 'std:022'
    WHEN pincode LIKE '11%'                            THEN 'std:011'
    WHEN pincode LIKE '70%'                            THEN 'std:033'
    WHEN pincode LIKE '50%'                            THEN 'std:040'
    WHEN pincode LIKE '38%'                            THEN 'std:079'
    ELSE NULL
  END
  WHERE std_city_code IS NULL AND pincode IS NOT NULL AND pincode != ''
  ${vendorRowId ? 'AND id = ?' : ''}`, [vendorRowId]);

// ─── Validation ──────────────────────────────────────────────────────────────

// A product with variants is fine when at least one variant is; the errors say what is wrong with the others.
const checkProduct = async (conn, productRowId, vendor) => {
  const [[product]] = await conn.query('SELECT * FROM products WHERE id = ?', [productRowId]);
  const [[category]] = await conn.query('SELECT * FROM category_map WHERE tenant_id = ? AND cottkart_category_id = ?',
    [product.tenant_id, String(product.category_id)]);
  const [variants] = await conn.query('SELECT * FROM product_variants WHERE product_id = ? AND is_active = 1 ORDER BY id', [productRowId]);
  const checks = (variants.length ? variants : [null]).map(variant => ({ variant, ...validateItem(product, vendor, { variant, category }) }));
  const errors = [...new Set(checks.flatMap(c => c.errors.map(e =>
    (checks.every(other => other.errors.includes(e)) ? e : `variant ${c.variant.external_variant_id}: ${e}`))))];
  await conn.query('UPDATE products SET validation_status = ?, validation_errors = ? WHERE id = ?',
    [checks.some(c => c.ok) ? 'ok' : 'excluded', errors.length ? json(errors) : null, productRowId]);
};

// A vendor that starts or stops being allowed to sell changes the status of all its items, which also moves their updated_at
const checkVendor = async (conn, tenantId, vendorId) => {
  const vendor = await findVendor(conn, tenantId, vendorId);
  const { ok, errors } = validateVendor(vendor);
  await conn.query('UPDATE vendors SET validation_status = ?, validation_errors = ? WHERE id = ?',
    [ok ? 'ok' : 'excluded', ok ? null : json(errors), vendor.id]);
  const [products] = await conn.query('SELECT id FROM products WHERE vendor_id = ? AND external_updated_at IS NOT NULL ORDER BY id', [vendor.id]);
  for (const { id } of products) await checkProduct(conn, id, vendor);
};

// ─── Vendors ─────────────────────────────────────────────────────────────────

// v: an A1/A2 vendor. False when we already have newer data, or when the vendor never joined ONDC.
const upsertVendor = async (tenantId, v) => {
  const at = toTime(v.updated_at);
  const { address, gps, support } = v;
  const row = {
    business_name: v.store_name ?? '', phone: v.phone, email: v.email, logo_url: v.logo_url,
    address: [address?.line1, address?.line2, address?.locality].filter(Boolean).join(', ') || null,
    address_line1: address?.line1, locality: address?.locality, city: address?.city, state: address?.state,
    pincode: address?.pincode ? String(address.pincode) : null,
    latitude: gps?.lat, longitude: gps?.lng, gps: gps?.lat && gps.lng ? `${gps.lat},${gps.lng}` : null,
    status: ['active', 'pending'].includes(v.status) ? v.status : 'suspended',
    kyc_status: v.kyc_status, pan_verified: flag(v.pan_verified), bank_verified: flag(v.bank_verified), gstin: v.gstin || null,
    ondc_opt_in: flag(v.ondc_opt_in), ondc_terms_accepted_at: v.ondc_terms_accepted_at ? toTime(v.ondc_terms_accepted_at) : null,
    fssai_number: v.fssai_number, fssai_doc_verified: flag(v.fssai_doc_verified),
    // a plain date stays as it is: turning it into a time could move it by a day
    fssai_valid_to: /^\d{4}-\d\d-\d\d/.test(v.fssai_valid_to) ? v.fssai_valid_to.slice(0, 10) : v.fssai_valid_to ? toTime(v.fssai_valid_to) : null,
    support_name: support?.name, support_phone: support?.phone, support_email: support?.email,
    store_hours: json(v.store_hours), holidays: json(v.holidays), serviceability: json(v.serviceability),
    prep_time_minutes: v.prep_time_minutes, external_updated_at: at,
  };
  return inTransaction(async conn => {
    const old = await findVendor(conn, tenantId, v.id, 'FOR UPDATE');
    if (old ? old.external_updated_at > at : !row.ondc_opt_in) return false;
    const cityRow = old && old.pincode !== row.pincode ? { ...row, std_city_code: null } : row;
    await conn.query('INSERT INTO vendors SET ? ON DUPLICATE KEY UPDATE ?', [{ tenant_id: tenantId, external_vendor_id: String(v.id), ...row }, cityRow]);
    await backfillCityCodes(conn, (await findVendor(conn, tenantId, v.id)).id);
    await checkVendor(conn, tenantId, v.id);
    return true;
  });
};

// CottKart no longer has this vendor. `at` is the time of the event, if there was one.
const suspendVendor = (tenantId, vendorId, at = null) => inTransaction(async conn => {
  const old = await findVendor(conn, tenantId, vendorId, 'FOR UPDATE');
  if (!old?.external_updated_at || (at && old.external_updated_at > toTime(at))) return false;
  await conn.query("UPDATE vendors SET status = 'suspended', external_updated_at = ? WHERE id = ?", [at ? toTime(at) : old.external_updated_at, old.id]);
  await checkVendor(conn, tenantId, vendorId);
  return true;
});

// ─── Products ────────────────────────────────────────────────────────────────

// shortcut: a sale that starts or ends without a product edit shows the new price after the next full sync.
// The quote (B1) is always right. Store the sale window when that day of difference matters.
const currentPrice = p => {
  const now = Date.now();
  const onSale = Number(p.sale_price) > 0 && (!p.sale_from || toTime(p.sale_from) <= now) && (!p.sale_to || toTime(p.sale_to) >= now);
  return onSale ? p.sale_price : p.price ?? 0;
};

// Products can arrive before their vendor does. False when CottKart has no such vendor on ONDC.
const ensureVendor = async (tenantId, vendorId, client) => {
  if ((await findVendor(pool, tenantId, vendorId))?.external_updated_at) return true;
  try {
    return await upsertVendor(tenantId, await client.call('A2', { params: { id: vendorId } }));
  } catch (e) {
    if (e.code === 'NOT_FOUND') return false;
    throw e;
  }
};

// True when something about the variants changed
const saveVariants = async (conn, tenantId, productRowId, variants, at) => {
  const read = async () => (await conn.query(`SELECT external_variant_id, sku, attributes, price, mrp, stock, weight_grams, images, is_active, stock_updated_at
    FROM product_variants WHERE product_id = ? ORDER BY id FOR UPDATE`, [productRowId]))[0];
  const visible = rows => JSON.stringify(rows.map(({ stock_updated_at, ...row }) => row));
  const before = await read();
  for (const v of variants) {
    const old = before.find(b => b.external_variant_id === String(v.id));
    const row = { product_id: productRowId, sku: v.sku, attributes: json(v.attributes), price: v.price ?? 0, mrp: v.mrp,
      weight_grams: v.weight_grams, images: json(v.images), is_active: 1 };
    if (!(old?.stock_updated_at > at)) Object.assign(row, { stock: toStock(v.stock), stock_updated_at: at });
    await conn.query('INSERT INTO product_variants SET ? ON DUPLICATE KEY UPDATE ?', [{ tenant_id: tenantId, external_variant_id: String(v.id), ...row }, row]);
  }
  await conn.query('UPDATE product_variants SET is_active = 0 WHERE product_id = ? AND external_variant_id NOT IN (?)',
    [productRowId, ['', ...variants.map(v => String(v.id))]]);
  return visible(before) !== visible(await read());
};

// p: an A3/A4 product. False when we already have newer data, or when its vendor is not on ONDC.
const upsertProduct = async (tenantId, p, client) => {
  const at = toTime(p.updated_at);
  const row = {
    name: p.name ?? '', short_description: p.short_desc, description: p.long_desc,
    category: p.ondc_category, category_id: p.category_id, ondc_category: p.ondc_category, brand: p.brand,
    hsn_code: p.hsn_code, gst_rate: p.gst_rate, price: currentPrice(p), mrp: p.mrp, unit: p.unit,
    net_quantity_value: p.net_quantity?.value, net_quantity_unit: p.net_quantity?.unit,
    images: json(p.images), image_url: p.images?.[0], is_veg: flag(p.is_veg), food: json(p.food),
    is_returnable: flag(p.is_returnable), return_window: p.return_window_days ? `P${p.return_window_days}D` : null,
    is_cancellable: flag(p.is_cancellable), available_on_cod: flag(p.cod_available),
    time_to_ship: p.time_to_ship_minutes ? `PT${p.time_to_ship_minutes}M` : null,
    deleted_at: p.deleted_at ? toTime(p.deleted_at) : null,
    is_active: Number(!p.deleted_at && p.status === 'active' && p.approval_status === 'approved'),
  };
  if (!await ensureVendor(tenantId, p.vendor_id, client)) return false;
  return inTransaction(async conn => {
    const vendor = await findVendor(conn, tenantId, p.vendor_id, 'FOR SHARE');
    const id = toItemId(p.id);
    const [[old]] = await conn.query('SELECT external_updated_at, stock_updated_at FROM products WHERE tenant_id = ? AND external_product_id = ? FOR UPDATE', [tenantId, id]);
    if (old?.external_updated_at > at) return false;
    const keepStock = old?.stock_updated_at > at;
    const saved = { ...row, vendor_id: vendor.id, ...(keepStock ? {} : { stock: toStock(p.stock) }) };
    await conn.query('INSERT INTO products SET ? ON DUPLICATE KEY UPDATE ?', [{ tenant_id: tenantId, external_product_id: id, ...saved }, saved]);
    const [[{ rowId }]] = await conn.query('SELECT id AS rowId FROM products WHERE tenant_id = ? AND external_product_id = ?', [tenantId, id]);
    if (await saveVariants(conn, tenantId, rowId, p.variants || [], at)) await conn.query('UPDATE products SET updated_at = NOW() WHERE id = ?', [rowId]);
    await checkProduct(conn, rowId, vendor);
    await conn.query(`UPDATE products SET external_updated_at = ?, stock_updated_at = ?, last_synced_at = NOW(), ondc_sync_status = 'synced',
      updated_at = updated_at WHERE id = ?`, [at, keepStock ? old.stock_updated_at : at, rowId]);
    return true;
  });
};

// Deleted in CottKart at that time. Rows that never came from CottKart are left alone.
const removeProduct = async (tenantId, productId, at) => {
  const time = toTime(at);
  const [answer] = await pool.query(`UPDATE products SET is_active = 0, deleted_at = COALESCE(deleted_at, ?), external_updated_at = ?
    WHERE tenant_id = ? AND external_product_id = ? AND external_updated_at <= ?`, [time, time, tenantId, toItemId(productId), time]);
  return answer.affectedRows > 0;
};

// s: an A6 row. False when the item is unknown here or we have a newer stock.
const applyStock = async (tenantId, s) => {
  const at = toTime(s.updated_at);
  if (s.stock === null || s.stock === '' || !Number.isFinite(Number(s.stock))) throw new Error(`stock of product ${s.product_id} is not a number`);
  const stock = toStock(s.stock);
  return inTransaction(async conn => {
    const [[product]] = await conn.query(`SELECT id, stock, stock_updated_at FROM products
      WHERE tenant_id = ? AND external_product_id = ? AND external_updated_at IS NOT NULL FOR UPDATE`, [tenantId, toItemId(s.product_id)]);
    if (!product) return false;
    let [table, row] = ['products', product];
    if (s.variant_id) {
      table = 'product_variants';
      [[row]] = await conn.query('SELECT id, stock, stock_updated_at FROM product_variants WHERE product_id = ? AND external_variant_id = ? FOR UPDATE',
        [product.id, String(s.variant_id)]);
    }
    if (!row || row.stock_updated_at > at) return false;
    if (row.stock !== stock) {
      await conn.query(`UPDATE ${table} SET stock = ? WHERE id = ?`, [stock, row.id]);
      await conn.query('UPDATE products SET updated_at = NOW() WHERE id = ?', [product.id]);
    }
    await conn.query(`UPDATE ${table} SET stock_updated_at = ?, updated_at = updated_at WHERE id = ?`, [at, row.id]);
    return true;
  });
};

// ─── Categories ──────────────────────────────────────────────────────────────

// rows: the whole A7 answer. A category that is no longer in it stops being mapped.
const saveCategories = async (tenantId, rows) => {
  const mapped = (rows || []).filter(r => r.ondc_domain && r.ondc_category);
  if (!mapped.length) throw new Error('A7 has no mapped categories, the stored ones are kept');
  await inTransaction(async conn => {
    for (const r of mapped) {
      const row = { path: r.path, ondc_domain: r.ondc_domain, ondc_category: r.ondc_category, is_active: 1 };
      await conn.query('INSERT INTO category_map SET ? ON DUPLICATE KEY UPDATE ?', [{ tenant_id: tenantId, cottkart_category_id: String(r.category_id), ...row }, row]);
    }
    await conn.query('UPDATE category_map SET is_active = 0 WHERE tenant_id = ? AND cottkart_category_id NOT IN (?)', [tenantId, mapped.map(r => String(r.category_id))]);
  });
  return mapped.length;
};

module.exports = { upsertVendor, suspendVendor, upsertProduct, removeProduct, applyStock, saveCategories, backfillCityCodes };
