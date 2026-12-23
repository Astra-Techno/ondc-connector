// Refunds CottKart reports (W10 refund.processed). Returns and complaints add a listener to close their own case.
const { pool } = require('../../config/database');

const listeners = [];

// listener(refund, about). refund: the stored ondc_refunds row. about: the event, which may name the complaint_id,
// ondc_issue_id or return_request_id. Throws to be retried.
const onRefund = listener => { listeners.push(listener); };
const tellListeners = async (refund, about) => { for (const listener of listeners) await listener(refund, about); };

// Stores a refund once and returns its row. The same transfer reported again under a new event id is the same refund,
// unless it says it is for another return or complaint (about).
const recordRefund = async refund => {
  const find = async () => (await pool.query(
    'SELECT * FROM ondc_refunds WHERE tenant_id = ? AND (event_id = ? OR (ondc_order_id = ? AND utr = ? AND amount = ? AND (about IS NULL OR ? IS NULL OR about = ?))) ORDER BY id LIMIT 1',
    [refund.tenant_id, refund.event_id, refund.ondc_order_id, refund.utr, refund.amount, refund.about, refund.about]))[0][0];
  const known = await find();
  if (known) return known;
  await pool.query('INSERT INTO ondc_refunds SET ? ON DUPLICATE KEY UPDATE id = id', [refund]);
  return find();
};

module.exports = { onRefund, tellListeners, recordRefund };
