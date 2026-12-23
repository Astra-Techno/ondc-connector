// Complete live vendors and products. The real validator checks them; a name in `refuse` fails as well.
const validator = require('../../src/services/ondc/catalogValidator');
const refuse = new Set(); // business_name or product name
const refusable = (check, name) => (row, ...rest) => (refuse.has(row[name]) ? { ok: false, errors: ['refused by the test'] } : check(row, ...rest));
validator.validateVendor = refusable(validator.validateVendor, 'business_name');
validator.validateItem = refusable(validator.validateItem, 'name');

const { pool } = require('./ondcApp');

const insert = async (table, row) => {
  const values = Object.values(row).map(v => (v && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v));
  const [result] = await pool.query(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (?)`, [values]);
  return result.insertId;
};

const allWeek = (open, close) => [1, 2, 3, 4, 5, 6, 7].map(day => ({ day, open, close }));

const addVendor = (over = {}) => insert('vendors', {
  tenant_id: 1, external_vendor_id: '21', business_name: 'Green Farm', status: 'active', validation_status: 'ok',
  address: '4 Lake View Road, Edappally, Kochi', address_line1: '4 Lake View Road', locality: 'Edappally', city: 'Kochi', state: 'Kerala', pincode: '682024',
  std_city_code: 'std:0484', latitude: 10.0261, longitude: 76.3125, gstin: '32AAAAA0000A1Z5', pan_verified: 1, bank_verified: 1,
  kyc_status: 'verified', ondc_opt_in: 1, ondc_terms_accepted_at: '2026-01-01 00:00:00', fssai_number: '11323001000777', fssai_valid_to: '2030-01-01', fssai_doc_verified: 1,
  support_name: 'Green Farm Care', support_phone: '+918044440000', support_email: 'care@greenfarm.example', logo_url: 'https://img.example/logo.png',
  store_hours: allWeek('10:30', '19:45'), holidays: [], serviceability: { type: 'pan_india' }, prep_time_minutes: 60, ...over,
});

const addProduct = (vendorId, over = {}) => insert('products', {
  tenant_id: 1, vendor_id: vendorId, external_product_id: 'P10', name: 'Red Rice', description: 'Unpolished red rice', short_description: 'Red rice',
  category_id: 3, ondc_category: 'Foodgrains', hsn_code: '1006', gst_rate: 5, price: 120, mrp: 140, stock: 8, images: ['https://img.example/rice.webp'],
  net_quantity_value: 1, net_quantity_unit: 'kg', is_veg: 1, is_returnable: 1, return_window: 'P3D', is_cancellable: 1, time_to_ship: 'PT36H', available_on_cod: 0,
  food: { manufacturer_name: 'Kuttanad Mills', manufacturer_address: 'Alappuzha', country_of_origin: 'India', ingredients: 'Red rice',
    nutritional_info: 'Energy 350 kcal per 100 g', additives_info: 'No additives', shelf_life: '6 months' },
  is_active: 1, validation_status: 'ok', ...over,
});

const addVariant = (productId, over = {}) => insert('product_variants', {
  tenant_id: 1, product_id: productId, external_variant_id: '1', attributes: { weight: '1 kg' }, price: 120, mrp: 140, stock: 8, ...over,
});

const clear = async () => {
  refuse.clear();
  for (const table of ['catalog_subscriptions', 'ondc_transactions', 'products', 'vendors', 'category_map']) await pool.query(`DELETE FROM ${table}`);
  await insert('category_map', { tenant_id: 1, cottkart_category_id: '3', path: 'Food > Rice', ondc_domain: 'RET10', ondc_category: 'Foodgrains' });
};

module.exports = { refuse, insert, allWeek, addVendor, addProduct, addVariant, clear };
