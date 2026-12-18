const { pool } = require('../../config/database');
const logger = require('../../utils/logger');

// Stores why a buyer app or the network refused an item, on that item. The body has no fixed place for
// the item id (path, message or a field), so every id in our format is looked up within the tenant.
const saveCatalogRejection = async ({ context, message, errors, error }) => {
  const [[tenant]] = await pool.query(
    'SELECT tenant_id FROM tenant_ondc_config WHERE subscriber_id = ? AND is_active = 1 LIMIT 1', [context.bpp_id ?? null]);
  if (!tenant) throw new Error(`no tenant for bpp_id ${context.bpp_id}`);

  const reasonsOf = new Map();
  for (const reason of [errors || message?.errors || error || message?.error || []].flat()) {
    for (const [, id] of JSON.stringify(reason).matchAll(/\b(P\d+)(?:-V\d+)?\b/g)) {
      reasonsOf.set(id, (reasonsOf.get(id) || new Set()).add(reason));
    }
  }
  let saved = 0;
  for (const [id, reasons] of reasonsOf) {
    // updated_at stays: this is no product change, and pushing the item again would only get it refused again
    const [result] = await pool.query(
      'UPDATE products SET rejection_reason = ?, updated_at = updated_at WHERE tenant_id = ? AND external_product_id = ?',
      [JSON.stringify({ bap_id: context.bap_id, received_at: new Date().toISOString(), errors: [...reasons] }), tenant.tenant_id, id]
    );
    saved += result.affectedRows;
  }
  if (!saved) logger.warn('catalog_rejection names no product of ours', { tenant_id: tenant.tenant_id, txn: context.transaction_id });
};

module.exports = { saveCatalogRejection };
