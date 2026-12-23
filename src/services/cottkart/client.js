const axios = require('axios');
const crypto = require('crypto');
const { pool } = require('../../config/database');
const { decrypt } = require('../../utils/secretBox');
const { SELLER, makeError } = require('../../utils/ondcErrors');
const logger = require('../../utils/logger');
const contract21 = require('./contract21');

// The calls of docs/CONNECTOR_TASK_PLAN.md §3. ":x" is filled from params.
const CALLS = {
  A1: ['GET', '/vendors'],            A2: ['GET', '/vendors/:id'],
  A3: ['GET', '/products'],           A4: ['GET', '/products/:id'],
  A5: ['GET', '/products/:id/readiness'], A6: ['GET', '/stock'],
  A7: ['GET', '/categories/ondc-map'],
  B1: ['POST', '/quote'],             B2: ['POST', '/orders'],
  B2a: ['POST', '/orders/:id/release'], B3: ['GET', '/orders/:id'],
  B4: ['GET', '/orders/:id/tracking'], B5: ['POST', '/orders/:id/cancel'],
  B6: ['POST', '/orders/:id/returns'], B7: ['POST', '/complaints'],
  B8: ['POST', '/complaints/:id/messages'], B9: ['POST', '/settlements'],
};

class CottkartError extends Error {
  // code: CottKart's error code, or TIMEOUT / UNREACHABLE / NOT_CONFIGURED / HTTP_nnn
  constructor(call, code, message, { status = null, details = null } = {}) {
    super(`CottKart ${call}: ${code} ${message || ''}`.trim());
    Object.assign(this, { call, code, status, details });
    this.retryable = status === null || status >= 500;
  }
}

const sign = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

// One client per tenant. Throws CottkartError NOT_CONFIGURED when the tenant has no CottKart settings.
const cottkartClient = async tenantId => {
  const [[config]] = await pool.query(
    `SELECT cottkart_base_url, cottkart_api_key_enc, cottkart_webhook_secret_enc, cottkart_contract
     FROM tenant_ondc_config WHERE tenant_id = ? AND is_active = 1 LIMIT 1`, [tenantId]);
  if (!config?.cottkart_base_url || !config.cottkart_api_key_enc || !config.cottkart_webhook_secret_enc) {
    throw new CottkartError('client', 'NOT_CONFIGURED', `tenant ${tenantId} has no CottKart settings`);
  }
  const apiKey = decrypt(config.cottkart_api_key_enc);
  const secret = decrypt(config.cottkart_webhook_secret_enc);
  const base = new URL(config.cottkart_base_url.replace(/\/$/, ''));
  const contract = config.cottkart_contract;

  const once = async (name, method, path, raw) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const requestId = crypto.randomUUID();
    const started = Date.now();
    let status = null;
    try {
      const res = await axios.request({
        method, url: base.origin + path, data: raw || undefined, transformRequest: [d => d],
        timeout: name.startsWith('B') ? 5000 : 30000,
        headers: {
          'Content-Type': 'application/json', 'X-API-Key': apiKey, 'X-Request-Id': requestId, 'X-Timestamp': timestamp,
          'X-Signature': sign(secret, `${timestamp}.${method}.${path}.${raw}`),
        },
      });
      status = res.status;
      return res.data;
    } catch (e) {
      status = e.response?.status ?? null;
      const error = e.response?.data?.error;
      const code = error?.code || (status ? `HTTP_${status}` : /timeout|ECONNABORTED/i.test(`${e.code} ${e.message}`) ? 'TIMEOUT' : 'UNREACHABLE');
      throw new CottkartError(name, code, error?.message || e.message, { status, details: error?.details });
    } finally {
      // Path and status only: bodies hold buyer data
      logger.info(`CottKart ${name} ${method} ${path.split('?')[0]} [${status ?? 'no answer'}] ${Date.now() - started}ms ${requestId}`);
    }
  };

  const send = async (name, method, template, { params = {}, query = {}, body } = {}) => {
    const search = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null)).toString();
    const path = base.pathname.replace(/\/$/, '') + template.replace(/:(\w+)/g, (_, k) => encodeURIComponent(params[k])) + (search ? `?${search}` : '');
    const raw = body === undefined ? '' : JSON.stringify(body);
    // B calls run while the buyer app waits, or from the outbox, which does its own retrying
    const attempts = name.startsWith('A') ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        return await once(name, method, path, raw);
      } catch (e) {
        if (!e.retryable || attempt >= attempts) throw e;
        await new Promise(r => setTimeout(r, 500 * 2 ** attempt));
      }
    }
  };

  return {
    contract,
    // call('A3', { query: { page: 1 } }) | call('B5', { params: { id }, body }). Returns the JSON answer.
    async call(name, args = {}) {
      if (contract !== '2.1') return send(name, ...CALLS[name], args);
      let res;
      try {
        for (const r of contract21.requests(name, args)) res = await send(name, r.method, r.path, r);
      } catch (e) {
        const answer = e instanceof CottkartError && contract21.failure(name, e);
        if (answer) return answer;
        throw e;
      }
      return contract21.answer(name, res, args);
    },
  };
};

// The one place where a CottKart failure becomes an ONDC error
const toOndcError = err => {
  const byCode = {
    OUT_OF_STOCK: SELLER.ITEM_QTY_UNAVAILABLE, NOT_FOUND: SELLER.ITEM_NOT_FOUND,
    NOT_SERVICEABLE: SELLER.DROPOFF_NOT_SERVICEABLE,
  };
  return makeError(byCode[err.code] || SELLER.INTERNAL_ERROR);
};

module.exports = { cottkartClient, CottkartError, toOndcError, CALLS };
