// Incremental catalog: buyer apps ask for it with /search catalog_inc and get only what changed.
// "Changed" is updated_at of products, product_variants and vendors, compared with last_pushed_at.
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../../config/database');
const logger = require('../../utils/logger');
const { alert } = require('../alerts');
const { sendCallback } = require('./order.service');
const { buildItem, sellableItem, isListable, loadCategories, markListed, cityFilter } = require('./liveCatalog');

// shortcut: a change committed more than this after its UPDATE ran waits for the next full catalog; raise it if a sync uses long transactions
const COMMIT_MARGIN_SECONDS = 60;
// The database pool has 10 connections and requests need some too
const PARALLEL = 5;
const REFUSED_HOURS = 24;

const inWindow = col => `(${col} >= FROM_UNIXTIME(?) AND ${col} < FROM_UNIXTIME(?))`;

// Whole unix seconds, the precision of updated_at. Never in the future. Null when it is no date.
const toSeconds = time => {
  const seconds = Math.floor(Date.parse(time) / 1000);
  return Number.isNaN(seconds) ? null : Math.min(seconds, Math.floor(Date.now() / 1000));
};
const readRequest = inc => {
  const { mode, start_time, end_time } = Object.fromEntries((inc.list || []).map(t => [t.code, t.value]));
  return { mode, start: toSeconds(start_time), end: toSeconds(end_time) };
};

// ONDC's test catalogs also search production sellers daily, but refuse what we push them
const TEST_CATALOGS = /^(dev-|qa-|pre-?prod\.)gcr\.ondc\.org$/i;

// mode=start and mode=stop. The same request twice changes nothing: a running subscription keeps its place.
const saveSubscription = async (tenant, context, inc) => {
  const { mode, start } = readRequest(inc);
  if (mode === 'start' && /^prod/i.test(process.env.ONDC_ENV || '') && TEST_CATALOGS.test(context.bap_id || '')) return;
  if (mode === 'start') {
    const from = start ?? toSeconds(context.timestamp) ?? Math.floor(Date.now() / 1000);
    await pool.query(
      `INSERT INTO catalog_subscriptions (tenant_id, bap_id, bap_uri, city, transaction_id, context, last_pushed_at)
       VALUES (?, ?, ?, ?, ?, ?, FROM_UNIXTIME(?))
       ON DUPLICATE KEY UPDATE
         last_pushed_at = IF(is_active, last_pushed_at, VALUES(last_pushed_at)), is_active = 1, refused_since = NULL,
         bap_uri = VALUES(bap_uri), city = VALUES(city), context = VALUES(context)`,
      [tenant.id, context.bap_id, context.bap_uri, context.city || '*', context.transaction_id, JSON.stringify(context), from]
    );
  } else if (mode === 'stop') {
    await pool.query('UPDATE catalog_subscriptions SET is_active = 0 WHERE tenant_id = ? AND bap_id = ? AND transaction_id = ?',
      [tenant.id, context.bap_id, context.transaction_id]);
  }
};

const changedItems = (p, variants, vendor, category) => {
  const active = variants.filter(v => v.is_active);
  const current = active.length ? active.filter(v => p.changed || v.changed) : [null];
  const gone = variants.filter(v => !v.is_active && v.changed);
  return [...current, ...gone].map(v => sellableItem(p, vendor, v, category)
    // A buyer app can only disable what it has seen
    || (p.ondc_synced_at ? buildItem(p, vendor, v, category, true) : null)).filter(Boolean);
};

// Provider records with what changed from `from` up to, not including, `to`
const changedProviders = async (tenantId, city, from, to) => {
  const [products] = await pool.query(
    `SELECT p.*, ${inWindow('p.updated_at')} AS changed FROM products p
     WHERE p.tenant_id = ? AND (${inWindow('p.updated_at')}
       OR p.id IN (SELECT product_id FROM product_variants WHERE tenant_id = ? AND ${inWindow('updated_at')})) ORDER BY p.id`,
    [from, to, tenantId, from, to, tenantId, from, to]
  );
  const [variants] = products.length ? await pool.query(
    `SELECT v.*, ${inWindow('v.updated_at')} AS changed FROM product_variants v WHERE v.product_id IN (?) ORDER BY v.id`,
    [from, to, products.map(p => p.id)]
  ) : [[]];
  // A vendor no buyer app has seen yet only goes out in a full catalog (contract)
  const [vendors] = await pool.query(
    `SELECT v.*, ${inWindow('v.updated_at')} AS changed FROM vendors v
     WHERE v.tenant_id = ? AND v.ondc_registered_at IS NOT NULL AND (? IS NULL OR v.std_city_code = ?) ORDER BY v.id`,
    [from, to, tenantId, cityFilter(city), cityFilter(city)]
  );
  const categoryMap = await loadCategories(tenantId);
  const productsOf = Map.groupBy(products, p => p.vendor_id);
  const variantsOf = Map.groupBy(variants, v => v.product_id);

  const providers = [];
  for (const vendor of vendors) {
    const changed = productsOf.get(vendor.id) || [];
    if (!changed.length && !vendor.changed) continue;
    const id = vendor.external_vendor_id;
    if (!isListable(vendor)) {
      // A provider has one location here, so this covers the location too. No items with it (contract).
      if (vendor.changed) providers.push({ id, time: { label: 'disable', timestamp: vendor.updated_at.toISOString() } });
      continue;
    }
    const built = changed
      .map(p => ({ p, items: changedItems(p, variantsOf.get(p.id) || [], vendor, categoryMap.get(String(p.category_id)) || null) }))
      .filter(b => b.items.length);
    if (!built.length) continue;
    await markListed(vendor.id, built.map(b => b.p.id));
    providers.push({ id, items: built.flatMap(b => b.items) });
  }
  return providers;
};

// With 20003/20004/20005 the buyer app names the ids it does not have. Sending those again can never
// work and would block every later change, so they are dropped. Null when nothing can be dropped.
const withoutUnknown = (providers, answer) => {
  if (!/^\s*2000[345](\s*,\s*2000[345])*\s*$/.test(answer.nackCode || '')) return null;
  const text = JSON.stringify(answer.error || answer.message?.error || '').replace(/[\\"'\s]/g, '');
  const unknown = [...text.matchAll(/\{provider_id:([^,{}]+)(?:,(item|location)_id:([^,{}]+))?\}/g)];
  const isUnknown = (providerId, itemId) =>
    unknown.some(([, p, kind, id]) => p === providerId && (kind !== 'item' || id === itemId));
  const known = providers.filter(p => !isUnknown(p.id))
    .map(p => (p.items ? { ...p, items: p.items.filter(i => !isUnknown(p.id, i.id)) } : p))
    .filter(p => !p.items || p.items.length);
  const size = list => list.reduce((n, p) => n + 1 + (p.items?.length || 0), 0);
  return size(known) < size(providers) ? known : null;
};

// 'ok' once the buyer app has everything it can take, 'refused' when it says no, 'failed' when it doesn't answer
const sendChanges = async (config, context, providers, retries) => {
  while (providers.length) {
    const answer = await sendCallback(context.bap_uri, 'on_search', context, { catalog: { 'bpp/providers': providers } },
      config, retries, { 'X-ONDC-Search-Response': 'inc' });
    if (answer.acked) return 'ok';
    providers = withoutUnknown(providers, answer);
    // 401/403/404: the buyer app turns us away (e.g. a gateway of another environment), not a passing outage
    if (!providers) return answer.message?.ack?.status === 'NACK' || [401, 403, 404].includes(answer.httpStatus) ? 'refused' : 'failed';
    logger.warn(`Incremental on_search: ${context.bap_id} does not know some records, going on without them`, { txn: context.transaction_id });
  }
  return 'ok';
};

// start_time + end_time without a mode: one answer with the changes in between, none when nothing changed
const sendWindow = async (tenant, context, inc) => {
  const { mode, start, end } = readRequest(inc);
  if (mode) return;
  if (start === null || end === null || end < start) {
    logger.warn('catalog_inc without a mode or a valid start_time and end_time, ignored', { tenant_id: tenant.id, bap_id: context.bap_id, txn: context.transaction_id });
    return;
  }
  await sendChanges(tenant, context, await changedProviders(tenant.id, context.city, start, end + 1), 3);
};

const isUrgent = provider => provider.time?.label === 'disable' || provider.items?.some(i => i.quantity.available.count === '0');

const countRecords = providers => providers.reduce((n, p) => n + (p.items?.length ?? 1), 0);

// The same changes are refused every minute, so it would never get newer ones either
const countRefusal = async sub => {
  await pool.query('UPDATE catalog_subscriptions SET refused_since = COALESCE(refused_since, NOW()) WHERE id = ?', [sub.id]);
  const [off] = await pool.query(
    'UPDATE catalog_subscriptions SET is_active = 0 WHERE id = ? AND is_active = 1 AND refused_since < NOW() - INTERVAL ? HOUR', [sub.id, REFUSED_HOURS]);
  if (!off.affectedRows) return;
  logger.error(`Catalog subscription switched off: ${sub.bap_id} refused the changes for ${REFUSED_HOURS} hours`, { tenant_id: sub.tenant_id, txn: sub.transaction_id });
  await alert(`catalog_subscription_off ${sub.id}`, `Buyer app ${sub.bap_id} refused catalog changes for a day; its subscription is off until it asks again (tenant ${sub.tenant_id})`);
};

// → { ok, records }, or null when there is nothing to send
const pushToSubscriber = async (sub, to, everyChange) => {
  const from = Number(sub.from_seconds);
  const providers = await changedProviders(sub.tenant_id, sub.city, from, to);
  if (!providers.length || (!everyChange && !providers.some(isUrgent))) return null;
  const records = countRecords(providers);
  // One attempt: the next run is the retry
  const outcome = await sendChanges(sub, { ...sub.context, bap_uri: sub.bap_uri, message_id: uuidv4() }, providers, 1);
  if (outcome === 'refused') await countRefusal(sub);
  if (outcome !== 'ok') return { ok: false, records };
  // Not when the buyer app stopped and started again meanwhile, from another start_time
  await pool.query('UPDATE catalog_subscriptions SET last_pushed_at = FROM_UNIXTIME(?), refused_since = NULL WHERE id = ? AND last_pushed_at = FROM_UNIXTIME(?)', [to, sub.id, from]);
  return { ok: true, records };
};

// One sync_logs row per tenant that had something to send. A run without changes writes none: it runs every minute.
const logPush = async (tenantId, results, startedAt, everyChange) => {
  const failed = results.filter(r => !r.ok);
  const count = list => list.reduce((n, r) => n + r.records, 0);
  await pool.query('INSERT INTO sync_logs SET ?, completed_at = NOW()', [{
    tenant_id: tenantId, sync_type: 'incremental_push', status: failed.length ? 'failed' : 'success', started_at: startedAt,
    records_synced: count(results.filter(r => r.ok)), records_failed: count(failed),
    error_message: failed.length ? failed.map(r => `${r.bap_id}: ${r.error || 'changes not accepted'}`).join('; ') : null,
    metadata: JSON.stringify({ subscribers: results.length, every_change: everyChange }),
  }]);
};

// Runs every minute for what went out of stock or off sale; with everyChange for all changes.
const runIncrementalPush = async ({ everyChange }) => {
  const conn = await pool.getConnection();
  try {
    const [[lock]] = await conn.query("SELECT GET_LOCK(CONCAT(DATABASE(), '_incremental_push'), 0) AS ok");
    if (!lock.ok) return;
    try {
      const startedAt = new Date();
      const [[{ cutoff }]] = await conn.query('SELECT UNIX_TIMESTAMP() - ? AS cutoff', [COMMIT_MARGIN_SECONDS]);
      const [rows] = await conn.query(
        `SELECT s.*, UNIX_TIMESTAMP(s.last_pushed_at) AS from_seconds,
                oc.subscriber_id, oc.subscriber_url, oc.signing_private_key, oc.unique_key_id
         FROM catalog_subscriptions s
         JOIN tenants t ON t.id = s.tenant_id AND t.status = 'active' AND t.ondc_live = 1
         JOIN tenant_ondc_config oc ON oc.tenant_id = s.tenant_id AND oc.is_active = 1
         WHERE s.is_active = 1`
      );
      const subs = [...new Map(rows.map(s => [s.id, s])).values()]; // a tenant can have two config rows
      const results = [];
      const push = async sub => {
        const { tenant_id, bap_id } = sub;
        try {
          const result = await pushToSubscriber(sub, Number(cutoff), everyChange);
          return result && { tenant_id, bap_id, ...result };
        } catch (e) {
          logger.error(`Incremental push failed: ${e.message}`, { tenant_id, bap_id, txn: sub.transaction_id });
          return { tenant_id, bap_id, ok: false, records: 0, error: e.message };
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        while (subs.length) results.push(await push(subs.shift()));
      }));
      for (const [tenantId, own] of Map.groupBy(results.filter(Boolean), r => r.tenant_id)) await logPush(tenantId, own, startedAt, everyChange);
    } finally {
      await conn.query("SELECT RELEASE_LOCK(CONCAT(DATABASE(), '_incremental_push'))");
    }
  } finally {
    conn.release();
  }
};

module.exports = { saveSubscription, sendWindow, runIncrementalPush };
