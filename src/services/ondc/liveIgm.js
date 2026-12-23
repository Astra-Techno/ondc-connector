// Live complaints (IGM 2.0 and 1.0). igm2Workflow holds the rules; this file connects them to the database, to CottKart
// (B7, B8, complaint.updated, refund.processed) and to the buyer app.
// Every step is one transaction: the session in issue_grievances.session, and what must be sent in the outbox. So nothing
// is lost when the server stops, CottKart is down or the buyer app does not answer.
const { createHash, randomUUID } = require('crypto');
const { pool } = require('../../config/database');
const { enqueue, registerOutbox, runOutbox } = require('../cottkart/outbox');
const { permanentError } = require('../cottkart/events');
const { sendCallback, findOrder, getTenantByBppId } = require('./order.service');
const { createIgm2Workflow } = require('./igm2Workflow');
const { buildIgmOrderUpdate } = require('./igmOrderUpdate');
const { parseIgm2Issue } = require('./parseIgm2Issue');
const { sellerConfig } = require('./liveQuote');
const { wasRefused } = require('./liveOrder');
const { required } = require('./liveHandlers');
const { loadOrder } = require('./orderEvents');
const { wholeOrder, itemLine } = require('./orderParts');
const { onRefund } = require('./refunds');
const { IGM_TIMES } = require('./workflowPolicy');
const { ack, nack } = require('../../utils/response');
const { SELLER, makeError } = require('../../utils/ondcErrors');
const logger = require('../../utils/logger');

// The certified builders. Loaded when needed: the controller requires this file.
const builders = () => require('../../controllers/ondc.controller');

const orderIdOf = issue => issue.refs?.find(r => r.ref_type === 'ORDER')?.ref_id;
const imagesOf = (...holders) => [...new Set(holders.flatMap(h => [...(h?.images || []), ...(h?.media || [])])
  .map(i => (typeof i === 'string' ? i : i?.url || i?.uri)).filter(url => /^https?:\/\//i.test(url)))];
const refuse = error => Object.assign(new Error(error.message), { ondc: error });
const toDate = value => { const date = new Date(value ?? NaN); return Number.isNaN(date.getTime()) ? null : date; };
const runOutboxNow = () => runOutbox().catch(e => logger.error(`outbox run failed: ${e.message}`));

// ─── IGM 1.0 ⇄ the 2.0 session ───────────────────────────────────────────────

const V1_ACTIONS = { OPEN: 'OPEN', ESCALATE: 'ESCALATED', CLOSE: 'CLOSED' };
const fromV1 = (issue, context) => {
  const last = issue.issue_actions?.complainant_actions?.at(-1);
  const code = ['CLOSED', 'ESCALATED'].includes(issue.status) ? issue.status
    : issue.issue_type === 'GRIEVANCE' ? 'ESCALATED' : V1_ACTIONS[last?.complainant_action] || 'OPEN';
  // 1.0 actions have no id. A repeated request has the same one, a later request another.
  const id = `${code}:${issue.updated_at || context.message_id}`;
  const { name, person = { name }, contact } = issue.complainant_info || {};
  const text = issue.description || {};
  return {
    id: issue.id, status: code === 'ESCALATED' ? 'PROCESSING' : issue.status, v1: issue,
    category: issue.category, sub_category: issue.sub_category, issue_type: issue.issue_type, created_at: issue.created_at,
    complainant_id: context.bap_id,
    actors: [{ id: context.bap_id, type: 'CONSUMER', info: { person, contact } }],
    refs: [{ ref_type: 'ORDER', ref_id: issue.order_details?.id }, ...(issue.order_details?.items || []).map(i => ({ ref_type: 'ITEM', ref_id: i.id,
      tags: [{ list: [{ descriptor: { code: 'quantity.selected.count' }, value: String(i.quantity?.count ?? i.quantity ?? 1) }] }] }))],
    descriptor: { code: issue.category, short_desc: text.short_desc, long_desc: text.long_desc, images: imagesOf(text).map(url => ({ url })) },
    actions: [{ id, descriptor: { code, short_desc: last?.short_desc }, updated_at: last?.updated_at || issue.updated_at }],
    last_action_id: id,
  };
};

// The same step as a 1.0 message: on_issue answers /issue, on_issue_status brings news
const toV1 = (s, { api, unsolicited, context, extra }) => {
  const org = { name: `${s.tenant.subscriber_id}::${context.domain || 'ONDC:RET10'}` };
  const { contact } = s.respondentActor.info;
  const ours = s.actions.filter(a => a.action_by === s.respondentId)
    .map(a => ({ ...a, action_by: org.name, actor_details: { ...a.actor_details, contact } }));
  return {
    api: unsolicited ? 'on_issue_status' : api,
    context: builders().buildIgmContext(context),
    message: builders().buildIgmMessage(s.issue.v1, context, s.tenant.subscriber_id, ours, s.status === 'PROCESSING' ? 'OPEN' : s.status,
      extra.resolution ? { resolution: extra.resolution, resolution_provider: { respondent_info: {
        type: 'TRANSACTION-COUNTERPARTY-NP',
        organization: { org, contact, person: { name: 'Support Desk' } },
        resolution_support: { contact, gros: [{ person: s.groActor.info.person, contact: s.groActor.info.contact,
          gro_type: 'TRANSACTION-COUNTERPARTY-NP-GRO' }] },
      } } } : {}),
  };
};

// ─── session ─────────────────────────────────────────────────────────────────

const load = async (tenant, issueId) => {
  const [[row]] = await pool.query(
    'SELECT id, session FROM issue_grievances WHERE tenant_id = ? AND issue_id = ? AND session IS NOT NULL', [tenant.id, issueId]);
  if (!row) return null;
  return { ...row.session, tenant, processed: new Set(row.session.processed), jobs: [], rowId: row.id, loadedRevision: row.session.revision };
};

// Saves the session and queues what it has to send, or neither
const persist = async s => {
  const { tenant, jobs, rowId, loadedRevision, ...session } = s;
  const json = JSON.stringify({ ...session, processed: [...s.processed] });
  const rawPayload = { context: s.context, message: { issue: { ...s.issue, actions: s.actions, resolutions: s.resolutions, status: s.status } } };
  const parsed = parseIgm2Issue(rawPayload);
  const outcome = {
    status: s.dbStatus, raw_payload: JSON.stringify(rawPayload), session: json,
    resolution_action: s.selected?.descriptor.code ?? null, refund_amount: s.selected?.amount ?? null,
    resolved_at: toDate(parsed.resolvedAt), closed_at: toDate(parsed.closedAt),
  };
  let inserted = null;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    if (rowId) {
      const [saved] = await conn.query(
        "UPDATE issue_grievances SET ?, updated_at = NOW() WHERE id = ? AND CAST(session->>'$.revision' AS SIGNED) = ?", [outcome, rowId, loadedRevision]);
      if (!saved.affectedRows) throw new Error(`issue ${s.issue.id} was changed by another process`);
    } else {
      [inserted] = await conn.query('INSERT INTO issue_grievances SET ?', [{
        ...outcome, tenant_id: tenant.id, transaction_id: s.context.transaction_id, issue_id: s.issue.id, order_id: orderIdOf(s.issue),
        ondc_order_id: orderIdOf(s.issue), igm_version: s.v1 ? '1.0' : '2.0', category: parsed.category, sub_category: parsed.subCategory,
        description: parsed.shortDesc || '', descriptor_code: parsed.descriptorCode, complainant_name: parsed.complainant?.name,
        complainant_phone: parsed.complainant?.phone?.slice(0, 20), complainant_email: parsed.complainant?.email,
        item_id: parsed.itemId, provider_id: parsed.providerId, fulfillment_id: parsed.fulfillmentId,
      }]);
      // By the clock of the database, which is the one the alert job compares with
      await conn.query('UPDATE issue_grievances SET expected_response_by = FROM_UNIXTIME(?), expected_resolution_by = FROM_UNIXTIME(?) WHERE id = ?',
        [s.expected.response_by, s.expected.resolution_by, inserted.insertId]);
    }
    for (const job of jobs) await enqueue({ tenantId: tenant.id, ...job }, conn);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
  if (inserted) builders().emitIssueRaised([inserted], tenant.id, s.context, s.issue.id, parsed);
};

// A new complaint: the order must be one that this buyer app confirmed with us
const start = async s => {
  const orderId = orderIdOf(s.issue);
  const stored = orderId && await findOrder(orderId, s.tenant.id);
  const row = stored?.row;
  if (!row || row.is_test || row.bap_id !== s.context.bap_id || wasRefused(row)) throw refuse(makeError(SELLER.ORDER_NOT_FOUND));
  if (!row.cottkart_order_id) throw refuse(makeError(SELLER.ORDER_PROCESSING));
  const env = required(['SUPPORT_PHONE', 'SUPPORT_EMAIL', 'GRO_PHONE', 'GRO_EMAIL']);
  const actor = (id, type, name, phone, email) => ({ id, type, info: {
    org: { name: `${s.tenant.subscriber_id}::${s.context.domain || 'ONDC:RET10'}` }, person: { name }, contact: { phone, email } } });
  const now = Math.floor(Date.now() / 1000);
  Object.assign(s, {
    jobs: [], v1: !!s.issue.v1, cottkartOrderId: row.cottkart_order_id,
    expected: { response_by: now + IGM_TIMES.response.seconds, resolution_by: now + IGM_TIMES.resolution.seconds },
    // The buyer app may name us in its own words; our contact is what we say it is
    respondentActor: actor(s.respondentId, 'COUNTERPARTY_NP', 'Support Desk', env.SUPPORT_PHONE, env.SUPPORT_EMAIL),
    groActor: actor(`${s.respondentId}-GRO`, 'COUNTERPARTY_NP_GRO', 'Grievance Officer SNP', env.GRO_PHONE, env.GRO_EMAIL),
  });
};

// ─── to the buyer app ────────────────────────────────────────────────────────

const callbackJob = (ref, s, api, context, message) => ({ kind: 'complaint_callback', ref, body: { api, context, message },
  dedupeKey: createHash('sha256').update(JSON.stringify([s.issue.id, api, context.message_id, s.revision])).digest('hex') });

const send = (s, out) => {
  const { api, context, message } = s.v1 ? toV1(s, out) : out;
  // The times we promise, not the ones the buyer app filled in
  for (const part of ['response', 'resolution']) message.issue[`expected_${part}_time`] = { duration: IGM_TIMES[part].duration };
  s.jobs.push(callbackJob(s.issue.id, s, api, context, message));
};

registerOutbox('complaint_callback', {
  call: async job => {
    // Every message repeats the whole history, so an older one that comes late only confuses
    const [[newer]] = await pool.query(
      "SELECT 1 FROM cottkart_outbox WHERE tenant_id = ? AND kind = 'complaint_callback' AND ondc_ref = ? AND id > ? AND status = 'done' LIMIT 1",
      [job.tenant_id, job.ondc_ref, job.id]);
    if (newer) return;
    const { api, context, message } = job.payload;
    const answer = await sendCallback(context.bap_uri, api, context, message, await sellerConfig(job.tenant_id), 1); // the outbox does the retrying
    if (answer.acked) return;
    const nacked = answer.message?.ack?.status === 'NACK' || (answer.nackCode && answer.httpStatus < 500);
    throw Object.assign(new Error(`${api} not accepted [${answer.nackCode || answer.httpStatus || 'no answer'}]`),
      { retryable: !nacked || answer.nackCode === '23001' }); // 23001: the buyer app asks for a retry
  },
});

const onClose = async s => {
  const refund = s.selected?.descriptor.code === 'REFUND';
  if (s.orderUpdated || !s.selected || (s.v1 && !refund)) return; // 1.0 ends with the buyer's CLOSE
  const stored = await loadOrder(orderIdOf(s.issue));
  // Earlier returns and refunds are in it already. This one is from now on: every later message repeats it.
  const order = buildIgmOrderUpdate(s.issue, builders().currentLiveOrder(stored), s.selected, { live: true });
  const context = { ...stored.row.raw_payload.context, message_id: randomUUID() };
  s.jobs.push(callbackJob(stored.row.ondc_order_id, s, refund || s.escalated || s.proposalSent ? 'on_update' : 'on_status', context, { order }));
  if (refund) s.orderUpdated = true;
};

// ─── to CottKart ─────────────────────────────────────────────────────────────

// First in the queue: the buyer app may take long to answer
const forward = (s, code, action) => {
  const { issue } = s;
  if (code === 'OPEN') {
    const parsed = parseIgm2Issue({ context: s.context, message: { issue } });
    s.jobs.unshift({ kind: 'complaint', ref: issue.id, dedupeKey: issue.id, body: {
      ondc_issue_id: issue.id, ondc_order_id: orderIdOf(issue), cottkart_order_id: s.cottkartOrderId,
      category: parsed.category, sub_category: parsed.subCategory,
      description: [parsed.shortDesc, parsed.longDesc].filter(Boolean).join('\n'), images: imagesOf(issue.descriptor),
      complainant: { name: parsed.complainant?.name, phone: parsed.complainant?.phone, email: parsed.complainant?.email },
      expected_response_by: s.expected.response_by, expected_resolution_by: s.expected.resolution_by,
    } });
    return;
  }
  const given = issue.additional_info_required?.at(-1)?.info_provided?.issue_update_info;
  const texts = s.v1 && code === 'INFO_PROVIDED' ? [issue.descriptor, action.descriptor] : [action.descriptor, given];
  const said = [...new Set(texts.flatMap(t => [t?.short_desc, t?.long_desc]).filter(Boolean))].join('\n');
  const chosen = code === 'RESOLUTION_ACCEPTED' ? ` ${s.selected.descriptor.code} ${s.selected.amount || ''}`.trimEnd() : '';
  s.jobs.unshift({ kind: 'complaint_message', ref: issue.id,
    dedupeKey: createHash('sha256').update(JSON.stringify([issue.id, action.id])).digest('hex'),
    body: { message: said ? `${code}${chosen}: ${said}` : `${code}${chosen}`, images: imagesOf(...texts),
      action: code, ondc_action_id: action.id } });
};

registerOutbox('complaint', {
  call: 'B7',
  onDone: async (job, answer) => {
    if (!answer?.complaint_id) throw new Error('CottKart B7: an answer without a complaint_id');
    await pool.query('UPDATE issue_grievances SET cottkart_complaint_id = ? WHERE tenant_id = ? AND issue_id = ?',
      [String(answer.complaint_id), job.tenant_id, job.ondc_ref]);
  },
});
registerOutbox('complaint_message', {
  call: async (job, client) => {
    const [[row]] = await pool.query('SELECT cottkart_complaint_id AS id FROM issue_grievances WHERE tenant_id = ? AND issue_id = ?', [job.tenant_id, job.ondc_ref]);
    if (!row?.id) throw new Error('CottKart does not have the complaint yet');
    const [[earlier]] = await pool.query(
      "SELECT 1 FROM cottkart_outbox WHERE tenant_id = ? AND kind = 'complaint_message' AND ondc_ref = ? AND id < ? AND status IN ('pending', 'processing') LIMIT 1",
      [job.tenant_id, job.ondc_ref, job.id]);
    if (earlier) throw new Error('an earlier message has not arrived yet');
    let body = job.payload;
    if (client.contract === '2.1' && ['CLOSED', 'ESCALATED'].includes(body.action)) {
      // 2.1 closes or escalates by sending the first complaint again
      const [[first]] = await pool.query("SELECT payload FROM cottkart_outbox WHERE tenant_id = ? AND kind = 'complaint' AND ondc_ref = ? ORDER BY id LIMIT 1", [job.tenant_id, job.ondc_ref]);
      body = { ...body, complaint: typeof first?.payload === 'string' ? JSON.parse(first.payload) : first?.payload };
    }
    return client.call('B8', { params: { id: row.id }, body });
  },
});

const workflow = createIgm2Workflow({ mode: 'live', load, start, persist, send, forward, onClose,
  log: message => logger.error(`Complaint: ${message}`) });

// ─── entry points ────────────────────────────────────────────────────────────

// Runs the step before the ACK: a step that was not saved is refused, so the buyer app sends it again
const answer = async (req, res, work) => {
  const { context } = req.body;
  try {
    const tenant = await getTenantByBppId(context?.bpp_id);
    if (!tenant) throw new Error('no active tenant');
    await work(tenant);
  } catch (e) {
    const error = e.ondc || (e.refused ? makeError(SELLER.INVALID_REQUEST, e.message) : makeError(SELLER.INTERNAL_ERROR));
    logger[error.code === SELLER.INTERNAL_ERROR.code ? 'error' : 'warn'](`/${context?.action || 'issue'} refused: ${e.message}`, { txn: context?.transaction_id });
    return nack(res, context, error);
  }
  await ack(res, context);
  runOutboxNow();
};

const issue = (req, res) => answer(req, res, tenant => {
  const { context, message } = req.body;
  const received = message?.issue;
  if (!received?.id) throw refuse(makeError(SELLER.INVALID_REQUEST, 'issue.id is missing'));
  return workflow.handle(Array.isArray(received.actions) ? received : fromV1(received, context), context, tenant);
});

const issueStatus = (req, res) => answer(req, res, async tenant => {
  const { context, message } = req.body;
  if (!await workflow.status(context, tenant, message?.issue_id || message?.issue?.id)) {
    throw refuse(makeError(SELLER.INVALID_REQUEST, 'Unknown issue'));
  }
});

// complaint.updated (W9)
const complaintUpdated = async (data, { tenantId, event_id }) => {
  const [[row]] = await pool.query(
    `SELECT i.id, i.issue_id, i.igm_version, i.cottkart_complaint_id, i.order_id, i.item_id FROM issue_grievances i
     JOIN ondc_orders o ON o.tenant_id = i.tenant_id AND o.ondc_order_id = i.order_id
     WHERE i.tenant_id = ? AND i.session IS NOT NULL AND (i.issue_id = ? OR (? IS NULL AND i.cottkart_complaint_id = ?)) LIMIT 1`,
    [tenantId, data.ondc_issue_id ?? null, data.ondc_issue_id ?? null, String(data.complaint_id ?? '')]);
  if (!row) throw permanentError(`complaint.updated: no live issue ${data.ondc_issue_id || ''} / complaint ${data.complaint_id || ''}`);
  const name = `Issue ${row.issue_id}`;
  if (data.complaint_id != null && row.cottkart_complaint_id !== String(data.complaint_id)) {
    if (row.cottkart_complaint_id) throw permanentError(`${name}: CottKart complaint ${data.complaint_id}, we know ${row.cottkart_complaint_id}`);
    await pool.query('UPDATE issue_grievances SET cottkart_complaint_id = ? WHERE id = ?', [String(data.complaint_id), row.id]);
  }
  const highest = Math.max(0, ...[...(data.options || []), data.resolution || {}].map(o => Number(o.amount) || 0));
  if (highest) {
    const order = await loadOrder(row.order_id);
    // Without its own refund, so the same decision can come again
    const { quote, items } = wholeOrder({ ...order, complaints: order.complaints.filter(c => c.issue.id !== row.issue_id) });
    const itemIds = row.item_id ? [row.item_id] : [...new Set(items.map(i => i.id))];
    const left = (itemIds.length === 1 && itemLine(quote, itemIds[0]) || quote).price.value;
    if (highest > Number(left)) throw permanentError(`${name}: refund ${highest} is more than the ${left} that is left`);
  }
  let event = { ...data, event_id };
  if (row.igm_version === '1.0' && data.status === 'resolution_proposed' && data.options?.length) {
    // 1.0 has no choice: one option is the resolution (the buyer closes or escalates), several are a question
    event = data.options.length === 1 ? { ...event, status: 'resolved', resolution: data.options[0] }
      : { ...event, status: 'need_more_info', info_request: [data.message, data.options.map(o => `${o.code}${o.amount ? ` Rs ${o.amount}` : ''}`).join(' / ')].filter(Boolean).join(' ') };
  }
  await resume(row.issue_id, event, tenantId);
};

const resume = async (issueId, event, tenantId) => {
  const config = await sellerConfig(tenantId);
  if (!config) throw new Error(`tenant ${tenantId} has no active ONDC settings`);
  try {
    await workflow.resume(issueId, event, { id: tenantId, subscriber_id: config.subscriber_id });
  } catch (e) {
    throw e.refused ? permanentError(`Issue ${issueId}: ${e.message}`) : e;
  }
  runOutboxNow();
};

// refund.processed (W10). It may say which complaint or return it is for. Without that, a refund of exactly the agreed
// amount is ours; others belong to a return or a cancel. Tells the buyer app, unless closing the issue already did.
onRefund(async (refund, { complaint_id = null, ondc_issue_id = null, return_request_id = null } = {}) => {
  const named = complaint_id !== null || ondc_issue_id !== null;
  if (!named && return_request_id !== null) return;
  const [complaints] = await pool.query(
    `SELECT issue_id, cottkart_complaint_id, refund_amount, session->>'$.refunded' AS refunded FROM issue_grievances
     WHERE tenant_id = ? AND order_id = ? AND resolution_action = 'REFUND' AND session IS NOT NULL ORDER BY id`, [refund.tenant_id, refund.ondc_order_id]);
  const eventId = `refund:${refund.id}`;
  if (complaints.some(c => c.refunded === eventId)) return;
  const complaint = named
    ? complaints.find(c => (ondc_issue_id === null || c.issue_id === String(ondc_issue_id)) && (complaint_id === null || c.cottkart_complaint_id === String(complaint_id)))
    : complaints.find(c => !c.refunded && Number(c.refund_amount) === Number(refund.amount));
  // Retried: the refund can be faster than the decision (complaint.updated)
  if (named && !complaint) throw new Error(`refund ${refund.id}: no refunded complaint ${ondc_issue_id ?? ''} / CottKart ${complaint_id ?? ''} for order ${refund.ondc_order_id}`);
  if (complaint && !complaint.refunded) await resume(complaint.issue_id, { event_id: eventId, status: 'refunded', reason: refund.reason }, refund.tenant_id);
});

module.exports = { issue, issueStatus, complaintUpdated };
