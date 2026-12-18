const { pool } = require('../config/database');
const { nack } = require('../utils/response');
const { SELLER, makeError } = require('../utils/ondcErrors');
const { isCertificationContext } = require('../services/ondc/workflowPolicy');
const logger = require('../utils/logger');

const MAX_URI = 500; // the size of the bap_uri columns
const isText = value => value === undefined || value === null || ['string', 'number'].includes(typeof value);
const isUrl = value => { try { return /^https?:$/.test(new URL(value).protocol); } catch { return false; } };

// Runs before every ONDC handler, logger and database write.
const guardOndcRequest = async (req, res, next) => {
  const { context, message } = req.body || {};
  if (req.method !== 'POST' || !context) return next();
  const refuse = (error, why) => {
    logger.warn(`ONDC ${req.baseUrl} refused: ${why}`);
    return nack(res, null, error);
  };

  const { bap_id, bap_uri, bpp_id, bpp_uri, transaction_id, message_id, action } = context;
  const issue = message?.issue;
  const orderIds = [message?.order_id, message?.order?.id, issue?.order_details?.id,
    ...(Array.isArray(issue?.refs) ? issue.refs : []).filter(r => r?.ref_type === 'ORDER').map(r => r.ref_id)];
  const issueIds = [message?.issue_id, issue?.id];
  // An object would change the meaning of the database queries these are used in
  if (![bap_id, bap_uri, bpp_id, bpp_uri, transaction_id, message_id, action, ...orderIds, ...issueIds].every(isText)) {
    return refuse(makeError(SELLER.INVALID_REQUEST), 'an id is not text');
  }
  if ([bap_uri, bpp_uri].some(uri => String(uri ?? '').length > MAX_URI) || (bap_uri && !isUrl(bap_uri))) {
    return refuse(makeError(SELLER.INVALID_REQUEST, 'bap_uri or bpp_uri is not valid'), 'bad bap_uri or bpp_uri');
  }

  // The certification handlers play a script with sample values, so they must never get hold of a real order or complaint
  const orders = orderIds.filter(Boolean).map(String), issues = issueIds.filter(Boolean).map(String);
  if (isCertificationContext(context) && orders.length + issues.length) {
    try {
      const [live] = await pool.query(
        `SELECT 1 FROM ondc_orders WHERE is_test = 0 AND ondc_order_id IN (?)
         UNION ALL SELECT 1 FROM issue_grievances WHERE session IS NOT NULL AND issue_id IN (?) LIMIT 1`, [['', ...orders], ['', ...issues]]);
      if (live.length) return refuse(makeError(SELLER.ORDER_NOT_FOUND), `${bap_id} asked for a live order or complaint`);
    } catch (e) {
      return refuse(makeError(SELLER.INTERNAL_ERROR), e.message);
    }
  }
  next();
};

module.exports = { guardOndcRequest };
