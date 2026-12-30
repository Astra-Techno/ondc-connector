require('dotenv').config();
require('./src/utils/groupBy');
const express    = require('express');
const cors       = require('cors');
const helmet     = require('helmet');
const morgan     = require('morgan');
const rateLimit  = require('express-rate-limit');
const logger          = require('./src/utils/logger');
const { ondcTrace, subscribeLog } = require('./src/utils/logger');
const { buildAckBody } = require('./src/utils/response');
const { connectDB } = require('./src/config/database');
const { runMigrations } = require('./src/config/migrations');
const { loadAppConfig } = require('./src/config/appConfig');
const { backfillCityCodes } = require('./src/services/cottkart/catalogStore');
const { verifyOndcSignature } = require('./src/middleware/ondcSignature');
const { guardOndcRequest } = require('./src/middleware/ondcGuard');
const { requireAdmin } = require('./src/middleware/adminToken');
const { pushTxnLog, isLogPublisherConfigured, testAnalyticsPush, getTokenDiagnostics, getAnalyticsSubscriberId } = require('./src/services/ondc/logPublisher.service');
const {
  handleSearch,
  handleSelect,
  handleInit,
  handleConfirm,
  handleStatus,
  handleCancel,
  handleUpdate,
  handleTrack,
  handleSupport,
  handleRating,
  handleIssue,
  handleIssueStatus,
  handleInfo,
  handleRecon,
  handleOnRecon,
  triggerSendRecon,
  handleACK,
  triggerMerchantUpdate,
  triggerMerchantReturnUpdate,
  triggerMerchantCancel,
  triggerMerchantStatus,
  triggerMerchantStatusSequence,
  triggerIssueResolve,
  triggerSendReconReceiver,
  triggerSetOutOfStock,
  triggerClearOutOfStock,
  triggerPushOnSearch,
} = require('./src/controllers/ondc.controller');
const { isCertificationContext } = require('./src/services/ondc/workflowPolicy');
const { saveCatalogRejection } = require('./src/services/ondc/catalogRejection');
const { findOrder } = require('./src/services/ondc/order.service');
const { checkHealth } = require('./src/services/health');
const {
  LOGISTICS_DOMAIN,
  handleLogisticsOnSearch,
  handleLogisticsOnInit,
  handleLogisticsOnConfirm,
  handleLogisticsOnStatus,
  handleLogisticsOnTrack,
  relayTrackToLogistics,
  relayStatusToLogistics,
} = require('./src/controllers/logistics.controller');

const app  = express();
const PORT = process.env.PORT || 4000;

// Trust first proxy (Nginx) — required for express-rate-limit behind reverse proxy
app.set('trust proxy', 1);

// ─── Middleware ───────────────────────────────────────────────────────────────
const limiter = rateLimit({ windowMs: 60 * 1000, max: 300, message: { error: 'Too many requests' } });

app.use(helmet());
app.use(cors());
app.use(morgan('combined'));
const ONDC_PATHS = ['/search','/select','/init','/confirm','/status','/cancel','/track','/support','/rating','/issue','/issue_status','/update'];
const ONDC_CALLBACK_PATHS = ['/on_search','/on_select','/on_init','/on_confirm','/on_status','/on_cancel','/on_track','/on_update','/on_support','/on_rating','/on_issue','/on_issue_status','/on_info','/on_recon'];
const ALL_ONDC_PATHS = [...ONDC_PATHS, '/info', '/recon', '/catalog_rejection', ...ONDC_CALLBACK_PATHS];
// rawBody: signatures cover the exact bytes received, not the re-serialised JSON
const jsonBody = limit => express.json({ limit, verify: (req, _res, buf) => { req.rawBody = buf; } });
// Open to anyone, and every request is stored. Per sender address; the gateway sends all searches from one.
app.use(ALL_ONDC_PATHS, rateLimit({ windowMs: 60 * 1000, max: 1200, message: { error: 'Too many requests' } }), jsonBody('1mb'));
app.use(jsonBody('10mb'));
app.use(express.urlencoded({ extended: true }));
app.use('/api/', limiter);

// ─── Webhooks from CottKart ───────────────────────────────────────────────────
const { receiveWebhook } = require('./src/services/cottkart/inbox');
// High enough for a burst of stock changes
app.post('/webhooks/cottkart', rateLimit({ windowMs: 60 * 1000, max: 3000, message: { error: 'Too many requests' } }), receiveWebhook);

// ─── Static files (site verification) ─────────────────────────────────────────
const path = require('path');
app.use(express.static(path.join(__dirname, 'public')));

// ─── Health / verification ────────────────────────────────────────────────────
const GIT_COMMIT = (() => {
  try { return require('child_process').execSync('git rev-parse --short HEAD', { cwd: __dirname }).toString().trim(); } catch { return 'unknown'; }
})();
app.get('/health', async (req, res) => {
  const health = await checkHealth();
  const up = health.database === 'ok';
  res.status(up ? 200 : 503).json({
    status:        up ? 'ok' : 'down',
    service:       'ONDC Connector',
    version:       '1.0.0',
    commit:        GIT_COMMIT,
    subscriber_id: process.env.ONDC_SUBSCRIBER_ID,
    env:           process.env.ONDC_ENV,
    observability: isLogPublisherConfigured() ? 'enabled' : 'disabled — set ONDC_ANALYTICS_TOKEN',
    timestamp:     new Date().toISOString(),
    ...health,
  });
});

// Verify analytics token actually works (Pramaan sync-response tests depend on this)
app.get('/health/analytics', requireAdmin, async (req, res) => {
  if (!isLogPublisherConfigured()) {
    return res.status(503).json({ ok: false, error: 'ONDC_ANALYTICS_TOKEN not set' });
  }
  const result = await testAnalyticsPush();
  const tokenInfo = getTokenDiagnostics();
  let hint = 'Analytics API unreachable — check ONDC_ANALYTICS_URL and VPS outbound HTTPS';
  if (result.ok) {
    hint = 'Analytics API accepted on_select — Pramaan sync checks should pass';
  } else if (result.status === 401) {
    if (tokenInfo.jwt?.expired) {
      hint = 'JWT is expired — regenerate N.O. token in ONDC portal (step 2.b)';
    } else if (tokenInfo.jwt?.subscriber_mismatch) {
      hint = `JWT subscriber (${tokenInfo.jwt.subscriber_in_token}) does not match ONDC_SUBSCRIBER_ID (${tokenInfo.subscriber_id})`;
    } else {
      hint = 'JWT format is valid but ONDC rejected it. Regenerate N.O. token; if still 401, email support.pramaan@ondc.org to activate analytics access for your subscriber.';
    }
  }
  return res.status(result.ok ? 200 : 502).json({
    ok:       result.ok,
    status:   result.status,
    error:    result.error || null,
    token:    tokenInfo,
    hint,
    endpoint: process.env.ONDC_ANALYTICS_URL || 'https://analytics-api-pre-prod.aws.ondc.org/v1/api/push-txn-logs',
    analytics_subscriber_id: getAnalyticsSubscriberId(),
  });
});

app.get('/debug/logs', requireAdmin, async (req, res) => {
  try {
    const fs = require('fs');
    const path = require('path');
    const today = new Date().toISOString().split('T')[0];
    // Try both __dirname/logs and CWD/logs
    const candidates = [
      path.join(__dirname, 'logs', `ondc-${today}.log`),
      path.join(process.cwd(), 'logs', `ondc-${today}.log`),
    ];
    const logFile = candidates.find(f => fs.existsSync(f));
    if (!logFile) {
      return res.json({ error: 'Log file not found', tried: candidates, cwd: process.cwd(), dirname: __dirname });
    }
    const content = fs.readFileSync(logFile, 'utf8');
    const lines = content.trim().split('\n').slice(-150);
    return res.json({ file: logFile, count: lines.length, lines });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Workbench debug log — view or clear
app.get('/debug/workbench', requireAdmin, (req, res) => {
  try {
    const content = _fs.existsSync(wbLogFile) ? _fs.readFileSync(wbLogFile, 'utf8') : '';
    const lines = content.trim().split('\n').filter(Boolean);
    if (req.query.raw === '1') return res.type('text').send(content);
    return res.json({ lines: lines.length, log: lines.slice(-(parseInt(req.query.limit) || 100)) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});
app.delete('/debug/workbench', requireAdmin, (req, res) => {
  try {
    if (_fs.existsSync(wbLogFile)) _fs.writeFileSync(wbLogFile, '');
    return res.json({ cleared: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ONDC subscription challenge-response
// Registry POSTs encrypted challenge; we decrypt via X25519 shared secret + AES and return answer
const handleOnSubscribe = (req, res) => {
  try {
    subscribeLog.info(`/on_subscribe called — method: ${req.method}, body: ${JSON.stringify(req.body)}, query: ${JSON.stringify(req.query)}`);

    const challenge = req.body?.challenge || req.query?.challenge;
    if (!challenge) {
      return res.json({ status: 'ok', subscriber_id: process.env.ONDC_SUBSCRIBER_ID });
    }

    const encPrivKey = process.env.ONDC_ENCRYPTION_PRIVATE_KEY;
    if (!encPrivKey) {
      subscribeLog.warn('/on_subscribe: ONDC_ENCRYPTION_PRIVATE_KEY not set');
      return res.status(500).json({ error: 'encryption key not configured' });
    }

    // ONDC's public key (X25519) per registry — used for Diffie-Hellman shared secret
    const ONDC_PUB_KEYS = {
      'prod.registry.ondc.org':    'MCowBQYDK2VuAyEAwASk2D4O3p/tuD8f9sNQAQlwOU2w3DAumcOK9qHCFwI=',
      'preprod.registry.ondc.org': 'MCowBQYDK2VuAyEARa/WcMCzNQp4DWjvTI4DK7vHL6EdaHqN4GjFIu9wxxM=',
    };
    const registry = new URL(process.env.ONDC_REGISTRY_URL || 'https://preprod.registry.ondc.org').hostname;
    const ondcPubKeyB64 = process.env.ONDC_REGISTRY_PUBLIC_KEY || ONDC_PUB_KEYS[registry];
    if (!ondcPubKeyB64) {
      subscribeLog.error(`/on_subscribe: no public key known for ${registry}, set ONDC_REGISTRY_PUBLIC_KEY`);
      return res.status(500).json({ error: 'registry public key not configured' });
    }

    try {
      const nodeCrypto = require('crypto');

      // Build our X25519 private key from raw base64
      const rawPriv = Buffer.from(encPrivKey, 'base64');
      const privSeed = rawPriv.slice(rawPriv.length - 32); // last 32 bytes = raw key
      const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
      const privKeyObj = nodeCrypto.createPrivateKey({
        key: Buffer.concat([X25519_PKCS8_PREFIX, privSeed]),
        format: 'der', type: 'pkcs8',
      });

      // Build ONDC's X25519 public key
      const ondcPubKey = nodeCrypto.createPublicKey({
        key: Buffer.from(ondcPubKeyB64, 'base64'),
        format: 'der', type: 'spki',
      });

      // Derive shared secret via X25519 Diffie-Hellman
      const sharedSecret = nodeCrypto.diffieHellman({
        privateKey: privKeyObj,
        publicKey: ondcPubKey,
      });

      // AES-256-ECB decrypt using shared secret as key
      const decipher = nodeCrypto.createDecipheriv('aes-256-ecb', sharedSecret, null);
      decipher.setAutoPadding(false);
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(challenge, 'base64')),
        decipher.final(),
      ]).toString('utf8').replace(/\0+$/, '');

      return res.json({ answer: decrypted });
    } catch (e) {
      subscribeLog.error(`/on_subscribe decrypt failed: ${e.message}`);
      return res.status(500).json({ error: 'decrypt failed: ' + e.message });
    }
  } catch (err) {
    subscribeLog.error(`/on_subscribe error: ${err.message}`);
    return res.status(500).json({ error: 'on_subscribe failed' });
  }
};
app.get('/on_subscribe', handleOnSubscribe);
app.post('/on_subscribe', handleOnSubscribe);

// ─── ONDC request/response logger (Pramaan calls only) ──────────────────────
const PRAMAAN_BAP_ID = 'pramaan.ondc.org';
const ondcLogger = (req, res, next) => {
  const bap_id = req.body?.context?.bap_id || '';
  if (!bap_id.includes(PRAMAAN_BAP_ID) || !isCertificationContext(req.body.context)) return next();

  const start = Date.now();
  const originalJson = res.json.bind(res);

  res.json = (body) => {
    const action = req.body?.context?.action;
    const analytics = res.locals?.analyticsPush;

    ondcTrace.info({
      path:     req.path,
      bap_id,
      txn_id:   req.body?.context?.transaction_id,
      msg_id:   req.body?.context?.message_id,
      action,
      request:  req.body,
      response: body,
      analytics: analytics || null,
      ms:       Date.now() - start,
    });

    if (analytics && !analytics.ok) {
      logger.error('Pramaan sync-response log NOT in analytics', {
        type: analytics.type,
        txn:  req.body?.context?.transaction_id,
        error: analytics.error,
      });
    }

    return originalJson(body);
  };

  next();
};

// Publish inbound logs for non-sync APIs only (select/init/confirm handled in ack())
const pushInboundTxnLog = (req, res, next) => {
  const action = req.body?.context?.action;
  if (!action || !req.body?.context || req.body?.message === undefined) return next();
  if (['select', 'init', 'confirm'].includes(action)) return next();

  pushTxnLog(action, req.body).catch(() => {});
  next();
};

// Before every logger, so a refused request leaves one warning and no database row
app.use(ALL_ONDC_PATHS, verifyOndcSignature, guardOndcRequest);
app.use(ONDC_PATHS, ondcLogger);
app.use(ONDC_PATHS, pushInboundTxnLog);

// ─── Log inbound ONDC calls to DB (for dashboard Transactions page) ──────────
const { pool: _dbPool } = require('./src/config/database');
// The ONDC registry crawler searches all day; its rows were 99% of the table.
const isRegistryCrawler = ctx => ctx.action === 'search' && /(^|\.)gcr\.ondc\.org$/.test(ctx.bap_id || '');
const logInboundToDB = async (req, res, next) => {
  const ctx = req.body?.context;
  if (!ctx?.action || !ctx?.bpp_id || isRegistryCrawler(ctx)) return next();
  try {
    const [rows] = await _dbPool.query(
      `SELECT t.id FROM tenants t
       JOIN tenant_ondc_config c ON c.tenant_id = t.id
       WHERE c.subscriber_id = ? AND c.is_active = 1 LIMIT 1`,
      [ctx.bpp_id]
    );
    const tenantId = rows[0]?.id || null;
    await _dbPool.query(
      `INSERT INTO ondc_transactions (tenant_id, action, direction, transaction_id, message_id, bap_id, request_payload, status)
       VALUES (?, ?, 'inbound', ?, ?, ?, ?, 'success')`,
      [tenantId, ctx.action, ctx.transaction_id, ctx.message_id, ctx.bap_id, JSON.stringify(req.body)]
    );
  } catch (e) {
    logger.warn(`Inbound /${ctx.action} not logged: ${e.message}`, { txn: ctx.transaction_id });
  }
  next();
};
app.use([...ONDC_PATHS, '/info', '/recon'], logInboundToDB);

// ─── Workbench debug logger — appends all exchanges to a single log file ──
const _fs   = require('fs');
const _path = require('path');
_fs.mkdirSync(_path.join(__dirname, 'logs'), { recursive: true });
const wbLogFile = _path.join(__dirname, 'logs', 'workbench.log');
const WORKBENCH_BAP_ID = process.env.WORKBENCH_BAP_ID || 'workbench.ondc.tech';

// Shared helper — append one log entry in readable format
const logWorkbench = (direction, url, action, payload, response, error) => {
  try {
    let entry = `\n${'='.repeat(80)}\n`;
    entry += `[${new Date().toISOString()}] ${direction} — ${action}\n`;
    entry += `${'='.repeat(80)}\n`;
    entry += `request_url: ${url}\n`;
    entry += `request_payload:\n${JSON.stringify(payload, null, 2)}\n`;
    entry += `request_response:\n${JSON.stringify(response || null, null, 2)}\n`;
    if (error) entry += `error: ${JSON.stringify(error)}\n`;
    _fs.appendFileSync(wbLogFile, entry);
  } catch (e) {
    logger.warn('Workbench log write failed:', e.message);
  }
};
// Export for use in controller
app.locals.logWorkbench = logWorkbench;

const logWorkbenchInbound = (req, res, next) => {
  const ctx = req.body?.context;
  if (!ctx?.action || ctx?.bap_id !== WORKBENCH_BAP_ID || !isCertificationContext(ctx)) return next();
  const url = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
  // Capture response by intercepting res.json
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    logWorkbench('IN', url, ctx.action, req.body, body, null);
    return originalJson(body);
  };
  next();
};
app.use(ONDC_PATHS, logWorkbenchInbound);

// ─── ONDC Gateway endpoints (root-level, no auth) ────────────────────────────
app.post('/search',       handleSearch);
app.post('/select',       handleSelect);
app.post('/init',         handleInit);
app.post('/confirm',      handleConfirm);
app.post('/status',       handleStatus);
app.post('/cancel',       handleCancel);
app.post('/track',        handleTrack);
app.post('/support',      handleSupport);
app.post('/rating',       handleRating);
app.post('/issue',        handleIssue);
app.post('/issue_status', handleIssueStatus);
app.post('/info',         handleInfo);
app.post('/update',       handleUpdate);
app.post('/recon',        handleRecon);

// Merchant-initiated trigger endpoints (for Flow 3A/3B/3C testing). Certification runs only.
app.use('/trigger', (req, res, next) =>
  process.env.ENABLE_CERT_TRIGGERS === 'true' ? requireAdmin(req, res, next) : res.status(404).json({ error: 'Route not found' }));
// They send sample values, so never for a real order
app.use('/trigger/:name/:order_id', (req, res, next) => findOrder(req.params.order_id)
  .then(found => (found && !found.row.is_test ? res.status(409).json({ error: 'Live order: CottKart decides' }) : next()), next));
app.post('/trigger/merchant-update/:order_id',           triggerMerchantUpdate);
app.post('/trigger/merchant-return-update/:order_id',    triggerMerchantReturnUpdate);
app.post('/trigger/merchant-cancel/:order_id',           triggerMerchantCancel);
app.post('/trigger/merchant-status/:order_id',           triggerMerchantStatus);
app.post('/trigger/merchant-status-sequence/:order_id',  triggerMerchantStatusSequence);
app.post('/trigger/issue-resolve/:issue_id',             triggerIssueResolve);
app.post('/trigger/send-recon/:order_id',               triggerSendRecon);
app.post('/trigger/send-recon-receiver/:order_id',      triggerSendReconReceiver);
app.post('/trigger/set-out-of-stock',                    triggerSetOutOfStock);
app.post('/trigger/clear-out-of-stock',                  triggerClearOutOfStock);
app.post('/trigger/push-on-search',                      triggerPushOnSearch);

// GCR catalog validation feedback
app.post('/catalog_rejection', async (req, res) => {
  const context = req.body?.context;
  logger.warn(`GCR catalog_rejection: ${isCertificationContext(context) ? JSON.stringify(req.body) : `from ${context?.bap_id}, ${req.body?.errors?.length ?? 0} errors`}`,
    { txn: context?.transaction_id });
  try {
    if (context && !isCertificationContext(context)) await saveCatalogRejection(req.body);
  } catch (e) {
    logger.error(`catalog_rejection not saved: ${e.message}`, { txn: context.transaction_id });
  }
  res.json(buildAckBody(context, 'ACK'));
});

// ─── Logistics-aware callback dispatcher ──────────────────────────────────────
// When context.domain is logistics, dispatch to logistics handler then ACK.
// Otherwise fall through to retail handleACK.
const withLogistics = (action, logisticsHandler, retailHandler) => async (req, res, next) => {
  const domain = req.body?.context?.domain;
  if (domain === LOGISTICS_DOMAIN && logisticsHandler) {
    // ACK immediately, process async
    const ackBody = buildAckBody(req.body?.context);
    res.json(ackBody);
    setImmediate(() =>
      logisticsHandler(req.body).catch(e =>
        logger.error(`Logistics ${action} handler failed:`, e.message)
      )
    );
  } else {
    return retailHandler(req, res, next);
  }
};

// Callbacks we may receive from BAP or LSP
app.post('/on_search',       withLogistics('on_search',  handleLogisticsOnSearch,  handleACK('on_search')));
app.post('/on_select',       handleACK('on_select'));
app.post('/on_init',         withLogistics('on_init',    handleLogisticsOnInit,    handleACK('on_init')));
app.post('/on_confirm',      withLogistics('on_confirm', handleLogisticsOnConfirm, handleACK('on_confirm')));
app.post('/on_status',       withLogistics('on_status',  handleLogisticsOnStatus,  handleACK('on_status')));
app.post('/on_cancel',       handleACK('on_cancel'));
app.post('/on_track',        withLogistics('on_track',   handleLogisticsOnTrack,   handleACK('on_track')));
app.post('/on_update',       handleACK('on_update'));
app.post('/on_support',      handleACK('on_support'));
app.post('/on_rating',       handleACK('on_rating'));
app.post('/on_issue',        handleACK('on_issue'));
app.post('/on_issue_status', handleACK('on_issue_status'));
app.post('/on_info',         handleACK('on_info'));
app.post('/on_recon',        handleOnRecon);

// ─── API v1 routes ────────────────────────────────────────────────────────────
app.use('/api/v1/tenant',      require('./src/routes/tenant.routes'));
app.use('/api/v1/vendors',     require('./src/routes/vendor.routes'));
app.use('/api/v1/catalog',     require('./src/routes/catalog.routes'));
app.use('/api/v1/orders',      require('./src/routes/order.routes'));
app.use('/api/v1/webhooks',    require('./src/routes/webhook.routes'));
app.use('/api/v1/dashboard',   require('./src/routes/dashboard.routes'));
app.use('/api/v1/ondc',        require('./src/routes/ondc.routes'));
app.use('/api/v1/settlements', require('./src/routes/settlement.routes'));
app.use('/api/v1/igm',         require('./src/routes/igm.routes'));
app.use('/api/v1/config',      require('./src/routes/config.routes'));

// ─── Error handlers ───────────────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: 'Route not found' }));
// An unreadable or oversized body is the sender's mistake, not a server error
app.use((err, req, res, next) =>
  err.status >= 400 && err.status < 500 ? res.status(err.status).json({ error: 'Bad request' }) : next(err));
app.use((err, req, res, next) => {
  logger.error(err.stack);
  res.status(500).json({ error: 'Internal server error' });
});

// ─── Start ────────────────────────────────────────────────────────────────────
const start = async () => {
  await connectDB();
  try {
    await runMigrations();
    await loadAppConfig();
  } catch (e) {
    // New code on an old schema would lose orders, so stop; pm2 starts it again.
    logger.error(`Migrations or app_config failed, not starting: ${e.message}`);
    process.exit(1);
  }
  await backfillCityCodes().catch(e => logger.warn(`City code backfill failed: ${e.message}`));

  // Start background scheduler jobs
  try {
    const { startAllJobs } = require('./src/jobs/index');
    startAllJobs();
  } catch (e) {
    logger.warn('Scheduler jobs failed to start:', e.message);
  }

  app.listen(PORT, () => {
    logger.info(`ONDC Connector v1.0 running on port ${PORT}`);
    logger.info(`Subscriber ID: ${process.env.ONDC_SUBSCRIBER_ID}`);
    logger.info(`Environment:   ${process.env.ONDC_ENV}`);
    if (!isLogPublisherConfigured()) {
      logger.warn(
        'ONDC_ANALYTICS_TOKEN not set — sync response logs will NOT be pushed. ' +
        'Pramaan Flow 1A will fail select/init/confirm sync verification. ' +
        'Request token from tech@ondc.org'
      );
    } else {
      logger.info('ONDC Network Observability log publisher: enabled');
    }
  });
};

if (process.env.NODE_ENV !== 'test') start();
module.exports = app;
