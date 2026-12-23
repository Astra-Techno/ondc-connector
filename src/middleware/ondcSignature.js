const { verifyAuthHeader } = require('../utils/crypto');
const { nack } = require('../utils/response');
const { SELLER, makeError } = require('../utils/ondcErrors');
const logger = require('../utils/logger');

// Who must have signed: the buyer app, except for callbacks we receive as the buyer side of a
// logistics order. /on_recon comes from the buyer app too. Told by the path: the sender writes context.action.
const expectedSender = (path, context) =>
  (path.toLowerCase().startsWith('/on_') && !/^\/on_recon\/?$/i.test(path) ? context?.bpp_id : context?.bap_id);

// ONDC_SIGNATURE_MODE: off | log (default: check and only warn) | enforce (reject)
const verifyOndcSignature = async (req, res, next) => {
  const mode = process.env.ONDC_SIGNATURE_MODE || 'log';
  if (mode === 'off' || req.method !== 'POST') return next();

  const context = req.body?.context;
  const path = req.baseUrl || req.path;
  const body = req.rawBody || Buffer.alloc(0);
  let check = verifyAuthHeader(req.get('authorization'), body, expectedSender(path, context));
  // Set ONDC_GATEWAY_ID to also check the gateway that passed a /search on
  const gateway = /^\/search\/?$/i.test(path) && process.env.ONDC_GATEWAY_ID && req.get('x-gateway-authorization');
  if (gateway) check = check.then(result => (result.ok ? verifyAuthHeader(gateway, body, process.env.ONDC_GATEWAY_ID) : result));
  const report = result => {
    if (!result.ok) {
      logger.warn(`ONDC signature ${mode === 'enforce' ? 'rejected' : 'would be rejected'}: ${result.reason}`,
        { path, bap_id: context?.bap_id, txn: context?.transaction_id });
    }
    return result;
  };

  if (mode !== 'enforce') { // never delay the ACK while only logging
    check.then(report).catch(() => {});
    return next();
  }

  const result = report(await check);
  if (result.ok) return next();
  return result.unavailable
    ? nack(res, context, makeError(SELLER.INTERNAL_ERROR))
    : nack(res, context, makeError(SELLER.INVALID_SIGNATURE), 401);
};

module.exports = { verifyOndcSignature };
