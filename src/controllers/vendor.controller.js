const { pool } = require('../config/database');
const { success, error } = require('../utils/response');
const logger = require('../utils/logger');

// The vendor is paid by CottKart; these old columns are nobody's business here
const withoutBank = ({ bank_account, bank_ifsc, ...vendor }) => vendor;

// Get all vendors
const getVendors = async (req, res) => {
  try {
    const tenant = req.tenant;
    const { status, ondc_eligible, search, validation_status, page = 1, limit = 50 } = req.query;
    const offset = (page - 1) * limit;

    let where = 'WHERE tenant_id = ?';
    const params = [tenant.id];

    if (status) { where += ' AND status = ?'; params.push(status); }
    if (ondc_eligible === 'true') { where += ' AND status = "active"'; }
    if (search) { where += ' AND (business_name LIKE ? OR external_vendor_id = ?)'; params.push(`%${search}%`, search); }
    if (validation_status === 'unchecked') where += ' AND validation_status IS NULL';
    else if (validation_status) { where += ' AND validation_status = ?'; params.push(validation_status); }

    const [vendors] = await pool.query(`SELECT * FROM vendors ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), parseInt(offset)]);
    const [[{ count }]] = await pool.query(`SELECT COUNT(*) as count FROM vendors ${where}`, params);

    return success(res, { vendors: vendors.map(withoutBank), total: count, page: parseInt(page), limit: parseInt(limit) });
  } catch (err) {
    logger.error('Get vendors failed:', err.message);
    return error(res, err.message);
  }
};

// Get single vendor
const getVendor = async (req, res) => {
  try {
    const tenant = req.tenant;
    const [rows] = await pool.query(
      'SELECT * FROM vendors WHERE tenant_id = ? AND external_vendor_id = ?',
      [tenant.id, req.params.vendor_id]
    );
    if (!rows.length) return error(res, 'Vendor not found', 404);
    return success(res, withoutBank(rows[0]));
  } catch (err) {
    return error(res, err.message);
  }
};

// Update vendor
const updateVendor = async (req, res) => {
  try {
    const tenant = req.tenant;
    const updates = req.body;
    const [vendor] = await pool.query(
      'SELECT * FROM vendors WHERE tenant_id = ? AND external_vendor_id = ?',
      [tenant.id, req.params.vendor_id]
    );
    if (!vendor.length) return error(res, 'Vendor not found', 404);
    if (vendor[0].external_updated_at) return error(res, 'This vendor comes from CottKart. Change it there; it is updated here by itself.', 409);

    await pool.query(`
      UPDATE vendors SET
        business_name = COALESCE(?, business_name),
        gstin = COALESCE(?, gstin),
        phone = COALESCE(?, phone),
        email = COALESCE(?, email),
        address = COALESCE(?, address),
        city = COALESCE(?, city),
        state = COALESCE(?, state),
        pincode = COALESCE(?, pincode),
        gps = COALESCE(?, gps),
        updated_at = NOW()
      WHERE tenant_id = ? AND external_vendor_id = ?
    `, [
      updates.business_name, updates.gstin, updates.phone,
      updates.email, updates.address, updates.city,
      updates.state, updates.pincode, updates.gps,
      tenant.id, req.params.vendor_id
    ]);

    return success(res, null, 'Vendor updated');
  } catch (err) {
    return error(res, err.message);
  }
};

// The city buyers find the vendor in (std:<STD code>). The connector owns it (guessed from the pincode),
// so it can be corrected here even for a CottKart vendor. A pincode change in CottKart guesses it again.
const setCityCode = async (req, res) => {
  const code = req.body?.std_city_code;
  if (typeof code !== 'string' || !/^std:0\d{2,4}$/.test(code)) return error(res, 'City code must look like std:0427', 400);
  try {
    const [result] = await pool.query('UPDATE vendors SET std_city_code = ? WHERE tenant_id = ? AND external_vendor_id = ?',
      [code, req.tenant.id, req.params.vendor_id]);
    if (!result.affectedRows) return error(res, 'Vendor not found', 404);
    logger.info('Vendor city code set', { tenant_id: req.tenant.id, vendor: req.params.vendor_id, std_city_code: code });
    return success(res, { std_city_code: code }, 'City code saved');
  } catch (err) {
    return error(res, err.message);
  }
};

module.exports = { getVendors, getVendor, updateVendor, setCityCode };
