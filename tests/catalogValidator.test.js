const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateVendor, validateItem } = require('../src/services/ondc/catalogValidator');

const VENDOR = {
  status: 'active', kyc_status: 'verified', pan_verified: 1, gstin: '33ABCDE1234F1Z5', bank_verified: 1, address_line1: '1 Test Street', city: 'Chennai',
  state: 'Tamil Nadu', pincode: '600017', latitude: '13.0418000', longitude: '80.2341000', support_phone: '9000000002', support_email: 's@example.com',
  ondc_opt_in: 1, ondc_terms_accepted_at: new Date(), fssai_number: '10020042000001', fssai_valid_to: new Date(Date.now() + 1e10), fssai_doc_verified: 1,
  store_hours: [{ day: 'mon', open: '09:00', close: '21:00' }], serviceability: { type: 'pincode', pincodes: ['600001'] }, prep_time_minutes: 60,
};
const FOOD = { manufacturer_name: 'M', manufacturer_address: 'A', country_of_origin: 'IND', ingredients: 'I', nutritional_info: 'N', best_before: null, shelf_life: '12 months' };
const ITEM = {
  is_active: 1, deleted_at: null, name: 'Honey', images: ['https://img.example/a.webp'], ondc_category: 'Foodgrains', hsn_code: '0409', gst_rate: '5.00',
  price: '100.00', mrp: '120.00', net_quantity_value: '500.000', net_quantity_unit: 'gram', stock: 0, is_veg: 0, time_to_ship: 'PT2H', food: FOOD,
};
const CATEGORY = { is_active: 1, ondc_domain: 'RET10', ondc_category: 'Foodgrains' };
const VARIANT = { is_active: 1, price: '90.00', mrp: '95.00', stock: 3, weight_grams: null, images: null };
const today = new Date(); today.setHours(0, 0, 0, 0);

const vendor = over => validateVendor({ ...VENDOR, ...over });
const item = (over, options = {}) => validateItem({ ...ITEM, ...over }, VENDOR, { category: CATEGORY, ...options });
const food = over => ({ food: { ...FOOD, ...over } });

test('a complete vendor and item pass', () => {
  assert.deepEqual(vendor(), { ok: true, errors: [] });
  assert.deepEqual(vendor({ serviceability: { type: 'radius', radius_km: 5 }, fssai_valid_to: today }), { ok: true, errors: [] });
  assert.deepEqual(item(), { ok: true, errors: [] });
  assert.deepEqual(item({}, { variant: VARIANT }), { ok: true, errors: [] });
});

// Each case breaks one rule and must give exactly that one error
const VENDOR_CASES = [
  ['vendor is not active', { status: 'suspended' }],
  ['KYC is not verified', { kyc_status: 'pending' }, { kyc_status: null }],
  ['PAN is not verified', { pan_verified: 0 }],
  ['GSTIN is missing or not valid', { gstin: null }, { gstin: '33ABCDE' }],
  ['bank account is not verified', { bank_verified: 0 }],
  ['address is incomplete', { address_line1: ' ' }, { city: null }, { state: null }],
  ['pincode is not 6 digits', { pincode: '60001' }, { pincode: null }],
  ['GPS is missing or outside India', { latitude: null }, { longitude: null }, { latitude: '0.0000000', longitude: '0.0000000' }, { latitude: '51.5' }, { longitude: '110' }],
  ['support phone or email is missing', { support_phone: null }, { support_email: '' }],
  ['vendor has not opted in to ONDC', { ondc_opt_in: 0 }],
  ['ONDC terms are not accepted', { ondc_terms_accepted_at: null }],
  ['FSSAI number is not 14 digits', { fssai_number: '1234' }, { fssai_number: null }],
  ['FSSAI licence has expired or has no expiry date', { fssai_valid_to: null }, { fssai_valid_to: new Date(today - 864e5) }],
  ['FSSAI document is not verified', { fssai_doc_verified: 0 }],
  ['store hours are missing or not valid (closing after midnight is not possible)', { store_hours: [{ day: 'mon', open: '18:00', close: '02:00' }] }, { store_hours: [{ day: 'xyz', open: '09:00', close: '21:00' }] }, { store_hours: null }, { store_hours: [] }, { store_hours: [{ day: 'mon', open: '9am', close: '21:00' }] }],
  ['serviceability is missing or not valid', { serviceability: null }, { serviceability: { type: 'radius' } }, { serviceability: { type: 'pincode', pincodes: [] } }],
  ['preparation time is missing or over 24 hours', { prep_time_minutes: null }, { prep_time_minutes: 1441 }],
];
for (const [message, ...cases] of VENDOR_CASES) {
  test(`vendor: ${message}`, () => { for (const over of cases) assert.deepEqual(vendor(over), { ok: false, errors: [message] }, JSON.stringify(over)); });
}

const ITEM_CASES = [
  ['item is not on sale', { is_active: 0 }, { deleted_at: new Date() }],
  ['name is missing', { name: '' }],
  ['no https image', { images: null }, { images: ['uploads/a.webp'] }, { images: ['http://img.example/a.webp'] }],
  ['ONDC category is missing', { ondc_category: null }],
  ['HSN code is not 4 to 8 digits', { hsn_code: null }, { hsn_code: '123' }, { hsn_code: '123456789' }],
  ['GST rate is missing or no longer in use', { gst_rate: null }, { gst_rate: '0.00' }, { gst_rate: '12.00' }, { gst_rate: '28.00' }],
  ['price is missing', { price: '0.00' }],
  ['MRP is missing or below the price', { mrp: null }, { mrp: '99.99' }],
  ['net quantity or unit is missing or not known to ONDC', { net_quantity_unit: 'jar' }, { net_quantity_value: null }, { net_quantity_unit: '' }],
  ['stock is missing or negative', { stock: null }, { stock: -1 }],
  ['country of origin is missing or not a 3-letter code', food({ country_of_origin: '' }), food({ country_of_origin: 'China' })],
  ['time to ship is missing', { time_to_ship: null }],
  ['return window is missing', { is_returnable: 1, return_window: null }],
  ['veg / non-veg is missing', { is_veg: null }],
  ['manufacturer name or address is missing', food({ manufacturer_name: null }), food({ manufacturer_address: null })],
  ['ingredients are missing', food({ ingredients: null })],
  ['nutritional info is missing', food({ nutritional_info: null })],
  ['best before / shelf life is missing', food({ shelf_life: null })],
];
for (const [message, ...cases] of ITEM_CASES) {
  test(`item: ${message}`, () => { for (const over of cases) assert.deepEqual(item(over), { ok: false, errors: [message] }, JSON.stringify(over)); });
}

test('item: only categories mapped to RET10', () => {
  for (const category of [null, { ...CATEGORY, ondc_domain: 'RET12' }, { ...CATEGORY, is_active: 0 }])
    assert.deepEqual(item({}, { category }).errors, ['category is not mapped to RET10']);
});

test('item: the vendor must be allowed to sell', () => {
  for (const v of [null, { ...VENDOR, status: 'suspended' }])
    assert.deepEqual(validateItem(ITEM, v, { category: CATEGORY }).errors, ['vendor cannot sell on ONDC']);
});

test('item: a variant is checked on its own price, MRP, stock and weight', () => {
  assert.deepEqual(item({}, { variant: { ...VARIANT, mrp: '80.00' } }).errors, ['MRP is missing or below the price']);
  assert.deepEqual(item({}, { variant: { ...VARIANT, is_active: 0 } }).errors, ['item is not on sale']);
  assert.ok(item({ net_quantity_value: null }, { variant: { ...VARIANT, weight_grams: 250 } }).ok);
  assert.ok(item({ price: '0.00' }, { variant: VARIANT }).ok);
});

test('item: fresh fruit and vegetables need no packaging details', () => {
  assert.ok(item({ ondc_category: 'Fruits and Vegetables', food: { country_of_origin: 'IND' } }).ok);
});
