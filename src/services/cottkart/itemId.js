// ONDC item ids: "P10" for CottKart product 10, "P10-V3" for its variant 3.
// products.external_product_id holds "P10"; product_variants.external_variant_id holds "3".
const toItemId = (productId, variantId = null) => `P${productId}${variantId ? `-V${variantId}` : ''}`;

// → { product_id, variant_id } as CottKart knows them (strings), or null when it isn't one of ours
const fromItemId = itemId => {
  const m = /^P([^-]+)(?:-V(.+))?$/.exec(String(itemId ?? ''));
  return m ? { product_id: m[1], variant_id: m[2] || null } : null;
};

module.exports = { toItemId, fromItemId };
