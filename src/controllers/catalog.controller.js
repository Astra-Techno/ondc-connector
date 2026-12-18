const { pool } = require('../config/database');
const { success, error } = require('../utils/response');

// Which of these products came from CottKart: those are only changed there
const fromCottkart = async (tenantId, ids) => {
  if (!ids.length) return [];
  const [rows] = await pool.query(
    'SELECT external_product_id FROM products WHERE tenant_id = ? AND external_updated_at IS NOT NULL AND external_product_id IN (?)', [tenantId, ids.map(String)]);
  return rows.map(r => r.external_product_id);
};
const refuse = (res, ids) => error(res, `From CottKart, change it there: ${ids.join(', ')}. Nothing was changed.`, 409);

// Sync inventory only
const syncInventory = async (req, res) => {
  const tenant = req.tenant;
  const { inventory } = req.body;

  if (!inventory || !Array.isArray(inventory)) {
    return error(res, 'inventory array is required', 400);
  }

  try {
    const theirs = await fromCottkart(tenant.id, inventory.map(item => item?.product_id));
    if (theirs.length) return refuse(res, theirs);
  } catch (err) {
    return error(res, err.message);
  }

  let updated = 0, failed = 0;

  for (const item of inventory) {
    try {
      const [result] = await pool.query(`
        UPDATE products SET stock = ?, updated_at = NOW()
        WHERE tenant_id = ? AND external_product_id = ?
      `, [item.stock, tenant.id, item.product_id]);

      if (result.affectedRows > 0) updated++;
      else failed++;
    } catch (err) {
      failed++;
    }
  }

  return success(res, { total: inventory.length, updated, failed });
};

// Get products
const getProducts = async (req, res) => {
  try {
    const tenant = req.tenant;
    const { vendor_id, ondc_sync_status, is_active, search, validation_status, page = 1, limit = 50 } = req.query;
    const offset = (page - 1) * limit;

    let from = `
      FROM products p
      LEFT JOIN vendors v ON v.id = p.vendor_id
      WHERE p.tenant_id = ?
    `;
    const params = [tenant.id];

    if (vendor_id) {
      from += ' AND v.external_vendor_id = ?';
      params.push(vendor_id);
    }
    if (ondc_sync_status) { from += ' AND p.ondc_sync_status = ?'; params.push(ondc_sync_status); }
    if (is_active !== undefined) { from += ' AND p.is_active = ?'; params.push(is_active === 'true' ? 1 : 0); }
    if (search) { from += ' AND (p.name LIKE ? OR p.external_product_id = ?)'; params.push(`%${search}%`, search); }
    if (validation_status === 'unchecked') from += ' AND p.validation_status IS NULL';
    else if (validation_status) { from += ' AND p.validation_status = ?'; params.push(validation_status); }

    const [products] = await pool.query(
      `SELECT p.*, v.business_name as vendor_name, v.external_vendor_id ${from} ORDER BY p.created_at DESC, p.id DESC LIMIT ? OFFSET ?`,
      [...params, parseInt(limit), parseInt(offset)]);
    const [[{ count }]] = await pool.query(`SELECT COUNT(*) as count ${from}`, params);

    return success(res, { products, total: count, page: parseInt(page), limit: parseInt(limit) });
  } catch (err) {
    console.error('FULL ERROR:', err); return error(res, err.message);
  }
};

// Get single product
const getProduct = async (req, res) => {
  try {
    const tenant = req.tenant;
    const [rows] = await pool.query(
      'SELECT * FROM products WHERE tenant_id = ? AND external_product_id = ?',
      [tenant.id, req.params.product_id]
    );
    if (!rows.length) return error(res, 'Product not found', 404);
    return success(res, rows[0]);
  } catch (err) {
    console.error('FULL ERROR:', err); return error(res, err.message);
  }
};

// Delete product
const deleteProduct = async (req, res) => {
  try {
    const tenant = req.tenant;
    const theirs = await fromCottkart(tenant.id, [req.params.product_id]);
    if (theirs.length) return refuse(res, theirs);
    await pool.query(
      'UPDATE products SET is_active = 0, updated_at = NOW() WHERE tenant_id = ? AND external_product_id = ?',
      [tenant.id, req.params.product_id]
    );
    return success(res, null, 'Product deactivated');
  } catch (err) {
    console.error('FULL ERROR:', err); return error(res, err.message);
  }
};

module.exports = { syncInventory, getProducts, getProduct, deleteProduct };
