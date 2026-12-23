// W1-W4. products.updated_at moves when a product changes; the incremental push takes it from there.
const { cottkartClient } = require('../client');
const { onEvent } = require('../events');
const { upsertVendor, suspendVendor, upsertProduct, removeProduct, applyStock } = require('../catalogStore');

const timeOf = meta => meta.entity_updated_at || meta.occurred_at;

onEvent('stock.changed', (data, meta) => applyStock(meta.tenantId, { ...data, updated_at: timeOf(meta) }));

onEvent('product.updated', async (data, meta) => {
  const client = await cottkartClient(meta.tenantId);
  try {
    // data is the whole product, or only its id
    const product = data.updated_at ? data : await client.call('A4', { params: { id: data.product_id } });
    await upsertProduct(meta.tenantId, product, client);
  } catch (e) {
    if (e.code !== 'NOT_FOUND') throw e;
    await removeProduct(meta.tenantId, data.product_id, timeOf(meta));
  }
});

onEvent('product.deleted', (data, meta) => removeProduct(meta.tenantId, data.product_id, timeOf(meta)));

onEvent('vendor.updated', async (data, meta) => {
  const client = await cottkartClient(meta.tenantId);
  try {
    await upsertVendor(meta.tenantId, await client.call('A2', { params: { id: data.vendor_id } }));
  } catch (e) {
    if (e.code !== 'NOT_FOUND') throw e;
    await suspendVendor(meta.tenantId, data.vendor_id, timeOf(meta));
  }
});
