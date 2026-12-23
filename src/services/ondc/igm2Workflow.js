const { randomUUID } = require('crypto');

// IGM 2.0 state machine. Each issue is serialized so deferred events cannot
// race with incoming requests. Retries up to 3 times on transient failures.
//
// Generic IGM 2.0 BPP flow (10 steps):
//   1. issue(OPEN)              → BAP opens issue
//   2. on_issue(PROCESSING)     → BPP sync response
//   3. on_issue(NEED-MORE-INFO) → BPP unsolicited (deferred)
//   4. issue(INFO_PROVIDED)     → BAP provides info
//   5. on_issue(PROCESSING)     → BPP sync response (ack info)
//   6. on_issue(RESOLUTION_PROPOSED) → BPP unsolicited (deferred) with resolutions
//   7. issue(RESOLUTION_ACCEPTED)    → BAP accepts
//   8. on_issue(RESOLVED)       → BPP sync response
//   9. issue(CLOSED)            → BAP closes
//  10. on_status/on_update      → BPP unsolicited (via onClose)
//
// Rejection flow adds: RESOLUTION_REJECTED → PROCESSING → NEED-MORE-INFO → ESCALATED → ...
//
// mode 'cert' plays CottKart's part itself: steps 3 and 6 run on timers, sessions live in memory.
// mode 'live' never uses a timer: it waits for resume(), which brings what CottKart decided (W9). There the session is
// loaded before and saved after every step, and send() only stores the message in the session, so that persist() saves
// both at once. Extra functions for live: load(tenant, issueId), start(session) checks the order and fills in our
// contacts, forward(session, code, action) passes what the buyer did on to CottKart.
const CERT_STATES = {
  INFO_PROVIDED: ['AWAITING_INFO'],
  RESOLUTION_REJECTED: ['AWAITING_DECISION', 'AWAITING_INFO'],
  ESCALATED: ['AWAITING_DECISION', 'AWAITING_INFO', 'PROCESSING'],
  // Also accept from AWAITING_INFO — Workbench may skip INFO_PROVIDED/RESOLUTION_PROPOSED
  RESOLUTION_ACCEPTED: ['AWAITING_DECISION', 'AWAITING_INFO'],
  CLOSED: ['AWAITING_CLOSE'],
};
const UNDECIDED = ['PROCESSING', 'AWAITING_INFO', 'PROPOSING', 'AWAITING_DECISION'];
const LIVE_STATES = {
  INFO_PROVIDED: UNDECIDED,
  RESOLUTION_REJECTED: ['AWAITING_DECISION'],
  ESCALATED: [...UNDECIDED, 'AWAITING_CLOSE'],
  RESOLUTION_ACCEPTED: ['AWAITING_DECISION'],
  CLOSED: [...UNDECIDED, 'AWAITING_CLOSE'],
};
// The request itself is wrong: repeating it won't help
const refused = message => Object.assign(new Error(message), { refused: true });

const createIgm2Workflow = ({ mode = 'cert', send, persist, onClose, getRefundAmount, load, start, forward,
  schedule = setTimeout, log = () => {} }) => {
  const live = mode === 'live';
  const states = live ? LIVE_STATES : CERT_STATES;
  const sessions = new Map();
  const locks = new Map();
  // A live issue id is unique per tenant (as it is for CottKart); handle() checks that the transaction is the same
  const keyFor = (context, tenant, issueId) => JSON.stringify(live ? [tenant.id, issueId] : [tenant.id, context.transaction_id, issueId]);

  const serialize = (key, work) => {
    const previous = locks.get(key) || Promise.resolve();
    const result = previous.catch(() => {}).then(async () => {
      const current = sessions.get(key);
      const snapshot = current && structuredClone(current);
      try { return await work(); } catch (error) {
        if (snapshot) Object.assign(current, snapshot);
        else sessions.delete(key);
        throw error;
      }
    });
    locks.set(key, result);
    result.finally(() => { if (locks.get(key) === result) locks.delete(key); }).catch(() => {});
    return result;
  };

  const merge = (...groups) => [...new Map(groups.flat().filter(a => a?.id).map(a => [a.id, a])).values()];

  const makeAction = (s, code, refId, extra = {}) => ({
    id: randomUUID(),
    descriptor: { code, short_desc: code.replace(/_/g, ' '), ...extra },
    updated_at: new Date().toISOString(),
    action_by: s.respondentId,
    actor_details: { name: 'Support Desk' },
    ...(refId ? { ref_id: refId,
      ...(['RESOLUTION_PROPOSED', 'RESOLVED'].includes(code) ? { ref_type: 'RESOLUTIONS' } : {}) } : {}),
  });

  // Build on_issue message body with optional extra fields on the issue object
  const message = (s, extra = {}) => ({
    update_target: [{ path: 'issue.actions', action: 'APPENDED' }],
    issue: {
      ...s.issue,
      actors: merge(s.issue.actors || [], [s.respondentActor, ...(s.groActor ? [s.groActor] : [])]),
      actions: s.actions,
      ...(s.resolutions.length ? { resolutions: s.resolutions } : {}),
      status: s.status,
      respondent_ids: [s.respondentId],
      resolver_ids: [s.respondentId],
      last_action_id: s.actions.at(-1)?.id,
      updated_at: new Date().toISOString(),
      ...extra,
    },
  });

  const emit = async (s, context, unsolicited = false, api = 'on_issue', extra = {}) => {
    if (live) {
      s.extra = extra; // for /issue_status
      return send(s, { api, unsolicited, extra, context: { ...context, message_id: unsolicited ? randomUUID() : context.message_id },
        message: message(s, extra) });
    }
    const response = await send(context.bap_uri, api,
      { ...context, message_id: unsolicited ? randomUUID() : context.message_id },
      message(s, extra), s.tenant);
    if (response?.message?.ack?.status !== 'ACK') throw new Error(`IGM ${api} was not acknowledged`);
  };

  // Live steps are saved once, at the end
  const save = (s, dbStatus) => { if (live) s.dbStatus = dbStatus; else return persist(s, dbStatus); };

  // Unprompted next steps (ask for info, propose a resolution). Live issues wait for CottKart.
  const defer = (key, s, expected, work, attempt = 1) => {
    if (live) return;
    const revision = s.revision;
    schedule(() => serialize(key, async () => {
      if (s.revision !== revision || s.state !== expected) return;
      await work();
    }).catch(e => {
      log(e.message);
      if (attempt < 3 && s.revision === revision && s.state === expected) defer(key, s, expected, work, attempt + 1);
    }), 2000);
  };

  // Determine resolution action based on profile and escalation state
  const resolveAction = s => s.escalated ? 'REFUND' : 'NO-ACTION';

  // Send NEED-MORE-INFO with additional_info_required
  const sendNeedMoreInfo = async (s, desc) => {
    s.infoRequestCount = (s.infoRequestCount || 0) + 1;
    const infoName = s.infoRequestCount <= 1 ? 'INFO001' : `INFO${String(s.infoRequestCount).padStart(3, '0')}`;
    s.actions.push(makeAction(s, 'NEED-MORE-INFO', undefined, { name: infoName, ...(live ? { short_desc: desc } : {}) }));
    await emit(s, s.context, true, 'on_issue', {
      additional_info_required: [{
        info_required: {
          issue_update_info: {
            code: 'REASON',
            name: 'Additional information required',
            short_desc: desc || 'Please share additional details about the issue',
          },
          message_id: randomUUID(),
          updated_at: new Date().toISOString(),
        },
      }],
    });
    s.state = 'AWAITING_INFO';
  };

  // Send RESOLUTION_PROPOSED with resolutions (PARENT + child options)
  // Live: options = [{ code, amount }] and text, both from CottKart
  const sendResolutionProposed = async (s, options = [{ code: 'NO-ACTION' }, { code: 'REFUND' }], text) => {
    const parentId = `R_PARENT_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const itemId = s.issue.refs?.find(r => r.ref_type === 'ITEM')?.ref_id || (live ? null : 'I1');

    // Build resolutions array with PARENT and child options
    s.resolutions = [
      {
        id: parentId,
        descriptor: { code: 'PARENT', short_desc: 'PROVIDING RESOLUTION OPTIONS. PLEASE SELECT ONE' },
        updated_at: now,
        proposed_by: s.respondentId,
      },
      ...options.map(({ code, amount }) => ({
        id: `R_${code.replace('-', '_')}_${randomUUID().slice(0, 8)}`,
        ref_id: parentId,
        ref_type: 'PARENT',
        descriptor: { code, short_desc: code === 'REFUND' ? 'Providing refund for the item' : 'No action required' },
        updated_at: now,
        proposed_by: s.respondentId,
        ...(code === 'REFUND' ? { tags: [{
          descriptor: { code: 'RESOLUTION_DETAILS' },
          list: [
            ...(itemId ? [{ descriptor: { code: 'ITEM' }, value: itemId }] : []),
            { descriptor: { code: 'REFUND_AMOUNT' }, value: live ? amount : getRefundAmount ? String(getRefundAmount(s)) : '0.00' },
          ],
        }] } : {}),
      })),
    ];
    if (live) s.options = options.map((o, i) => ({ ...o, id: s.resolutions[i + 1].id }));

    s.actions.push(makeAction(s, 'RESOLUTION_PROPOSED', parentId, text ? { short_desc: text } : {}));
    s.status = 'RESOLVED';
    s.proposalSent = true;
    await emit(s, s.context, true);
    s.state = 'AWAITING_DECISION';
    await save(s, 'in_progress');
  };

  // Send RESOLVED with resolution details. Live: chosen = { code, amount, id, reason, reason_code }, agreed with CottKart
  const sendResolved = async (s, context, unsolicited = false, chosen = null) => {
    const act = chosen ? chosen.code : resolveAction(s);
    let refundAmount = chosen?.amount || '0.00';
    if (!chosen && act === 'REFUND' && getRefundAmount) {
      try { refundAmount = String(getRefundAmount(s)); } catch (_) { /* use default */ }
    }
    // Find the selected resolution from resolutions array
    const selectedRes = chosen ? chosen : s.resolutions.find(r => {
      const code = r.descriptor?.code;
      return act === 'NO-ACTION' ? code === 'NO-ACTION' : code === act;
    });
    s.actions.push(makeAction(s, 'RESOLVED', selectedRes?.id));
    s.status = 'RESOLVED';
    s.selected = { descriptor: { code: act === 'NO-ACTION' ? 'NO_ACTION' : act },
      ...(chosen ? { amount: chosen.amount, reason: chosen.reason, reason_code: chosen.reason_code } : {}) };
    const text = chosen?.reason || `Issue resolved — ${act.toLowerCase().replace(/_/g, ' ')}`;
    await emit(s, context, unsolicited, 'on_issue', {
      resolution: {
        network_issue_id: s.issue.id,
        short_desc: text,
        long_desc: text,
        resolution_remarks: text,
        resolution_action: 'RESOLVE',
        action_triggered: act,
        refund_amount: refundAmount,
      },
    });
    s.state = 'AWAITING_CLOSE';
    await save(s, 'resolved');
  };

  const handle = (issue, context, tenant, profile = 'igm') => {
    const key = keyFor(context, tenant, issue.id);
    return serialize(key, async () => {
      let s = live ? await load(tenant, issue.id) : sessions.get(key);
      if (live && s && (s.context.transaction_id !== context.transaction_id || s.context.bap_id !== context.bap_id)) {
        throw refused('This issue id belongs to another transaction');
      }
      const actions = Array.isArray(issue.actions) ? issue.actions : [];
      const incoming = actions.find(a => a.id === issue.last_action_id) || actions.at(-1);
      let code = incoming?.descriptor?.code;
      if (s?.v1 && code === 'OPEN') code = 'INFO_PROVIDED'; // IGM 1.0 has no action for it, the issue is just sent again
      const eventId = incoming?.id || context.message_id;
      if (s?.processed.has(eventId)) return;

      if (!s) {
        if (issue.status !== 'OPEN' || code !== 'OPEN') throw refused('Unknown IGM issue must start with OPEN');
        const respondent = issue.actors?.find(a => a.type === 'COUNTERPARTY_NP');
        const respondentId = respondent?.id || issue.respondent_ids?.[0] || tenant.subscriber_id;
        s = {
          tenant, context, issue: structuredClone(issue), profile,
          respondentId,
          respondentActor: respondent || {
            id: respondentId, type: 'COUNTERPARTY_NP',
            info: {
              org: { name: `${tenant.subscriber_id}::${context.domain || 'ONDC:RET10'}` },
              person: { name: 'Support Desk' },
              contact: {
                phone: process.env.SUPPORT_PHONE || '9059304940',
                email: process.env.SUPPORT_EMAIL || 'support@cottkart.com',
              },
            },
          },
          groActor: {
            id: `${respondentId}-GRO`, type: 'COUNTERPARTY_NP_GRO',
            info: {
              org: { name: `${tenant.subscriber_id}::${context.domain || 'ONDC:RET10'}` },
              person: { name: 'Grievance Officer SNP' },
              contact: {
                phone: process.env.GRO_PHONE || process.env.SUPPORT_PHONE || '9059304940',
                email: process.env.GRO_EMAIL || process.env.SUPPORT_EMAIL || 'support@cottkart.com',
              },
            },
          },
          actions: [], resolutions: [], processed: new Set(), revision: 0, state: 'NEW',
        };
        if (live) await start(s);
        else sessions.set(key, s);
      }
      if (s.state === 'CLOSED') return;
      s.context = structuredClone(context);
      s.issue = { ...s.issue, ...structuredClone(issue), ...(live ? { refs: s.issue.refs } : {}), // the order can't change halfway
        created_at: s.issue.created_at || issue.created_at || new Date().toISOString() };
      s.actions = merge(s.actions, actions);
      s.revision++;

      // ── OPEN: send PROCESSING, then defer NEED-MORE-INFO ──────────────────
      if (s.state === 'NEW') {
        s.actions.push(makeAction(s, 'PROCESSING'));
        s.status = 'PROCESSING';
        await emit(s, context);
        s.state = 'PROCESSING';
        await save(s, live ? 'open' : 'in_progress'); // live: in progress once CottKart reacts; igmSlaWatcher looks at 'open'
        defer(key, s, 'PROCESSING', () =>
          sendNeedMoreInfo(s, 'Please share additional details about the issue'));

      // ── INFO_PROVIDED: send PROCESSING (ack), then defer RESOLUTION_PROPOSED
      } else if (code === 'INFO_PROVIDED' && states.INFO_PROVIDED.includes(s.state)) {
        s.actions.push(makeAction(s, 'PROCESSING'));
        s.status = 'PROCESSING';
        await emit(s, context);
        s.state = 'PROPOSING';
        defer(key, s, 'PROPOSING', () => sendResolutionProposed(s));

      // ── RESOLUTION_REJECTED: re-process, then defer RESOLUTION_PROPOSED ───
      } else if (code === 'RESOLUTION_REJECTED' && states.RESOLUTION_REJECTED.includes(s.state)) {
        s.escalated = false; // rejection resets to re-evaluation
        s.actions.push(makeAction(s, 'PROCESSING', incoming.ref_id));
        s.status = 'PROCESSING';
        await emit(s, context);
        s.state = 'PROPOSING';
        defer(key, s, 'PROPOSING', () => sendResolutionProposed(s));

      // ── ESCALATED: mark escalated, send PROCESSING, defer RESOLUTION_PROPOSED
      } else if (code === 'ESCALATED' && states.ESCALATED.includes(s.state)) {
        s.escalated = true;
        s.actions.push(makeAction(s, 'PROCESSING', incoming.id));
        s.status = 'PROCESSING';
        await emit(s, context);
        s.state = 'PROPOSING';
        defer(key, s, 'PROPOSING', () => sendResolutionProposed(s));

      // ── RESOLUTION_ACCEPTED: send RESOLVED ────────────────────────────────
      } else if (code === 'RESOLUTION_ACCEPTED' && states.RESOLUTION_ACCEPTED.includes(s.state)) {
        // Determine which resolution was accepted from incoming ref_id
        let chosen = null;
        if (live) {
          chosen = s.options.find(o => o.id === incoming.ref_id) || (!incoming.ref_id && s.options.length === 1 && s.options[0]);
          if (!chosen) throw refused('RESOLUTION_ACCEPTED does not name one of the proposed resolutions');
        } else if (incoming.ref_id) {
          const accepted = s.resolutions.find(r => r.id === incoming.ref_id);
          if (accepted?.descriptor?.code === 'REFUND') s.escalated = true;
          else if (accepted?.descriptor?.code === 'NO-ACTION') s.escalated = false;
        }
        await sendResolved(s, context, false, chosen);

      // ── CLOSED: trigger onClose (sends on_status or on_update) ────────────
      } else if (issue.status === 'CLOSED' && code === 'CLOSED' && states.CLOSED.includes(s.state)) {
        // Live: the buyer may always close. An order message that can't be made must not stop that.
        if (live) await onClose(s).catch(e => log(`order message after closing ${s.issue.id} not made: ${e.message}`));
        else await onClose(s, context);
        s.status = 'CLOSED';
        s.state = 'CLOSED';
        await save(s, 'closed');

      } else {
        s.revision--;
        throw refused(`Unexpected IGM action ${code} in ${s.state}`);
      }
      s.processed.add(eventId);
      if (!live) return;
      if (['RESOLUTION_REJECTED', 'ESCALATED'].includes(code)) {
        if (s.dbStatus === 'resolved') s.dbStatus = 'in_progress';
        if (!s.orderUpdated) delete s.selected; // the old outcome no longer counts
      }
      forward(s, code, incoming);
      await persist(s);
    });
  };

  const optionOf = ({ code, action, amount }, message, reasonCode) => {
    const name = String(code || action || '').toUpperCase().replace('_', '-');
    if (!['REFUND', 'NO-ACTION'].includes(name)) throw refused(`resolution "${code || action}" is not supported`);
    if (name === 'NO-ACTION') return { code: name, reason: message };
    if (!(Number(amount) > 0 && Number.isFinite(Number(amount)))) throw refused('a REFUND without an amount');
    return { code: name, amount: Number(amount).toFixed(2), reason: message, reason_code: reasonCode };
  };
  const sameOptions = (a = [], b) => a.length === b.length && a.every((o, i) => o.code === b[i].code && o.amount === b[i].amount);

  // Live: CottKart moved the complaint. event = the data of complaint.updated plus event_id, or
  // { event_id, status: 'refunded', reason } when the refund was paid (W10). The same event, or the same news, counts once.
  const resume = (issueId, event, tenant) => serialize(keyFor(null, tenant, issueId), async () => {
    const s = await load(tenant, issueId);
    if (!s) throw refused(`unknown issue ${issueId}`);
    if (s.processed.has(event.event_id)) return;
    const text = event.message || undefined;
    if (event.status === 'refunded') {
      s.refunded = event.event_id;
      if (event.reason) s.selected.reason = event.reason;
      if (!s.orderUpdated) await onClose(s);
    } else if (s.state === 'CLOSED') {
      log(`issue ${issueId} is closed, CottKart's "${event.status}" is not passed on`);
    } else if (event.status === 'processing') {
      if (s.dbStatus === 'open') s.dbStatus = 'in_progress'; // the buyer app already has PROCESSING
    } else if (event.status === 'resolved') {
      if (!event.resolution) throw refused('resolved without a resolution');
      const chosen = optionOf(event.resolution, text, event.resolution.reason_code);
      if (s.state === 'AWAITING_CLOSE') {
        if (!sameOptions([chosen], [{ code: s.selected.descriptor.code.replace('_', '-'), amount: s.selected.amount }])) {
          throw refused(`already resolved as ${s.selected.descriptor.code} ${s.selected.amount || ''}`);
        }
      } else {
        await sendResolved(s, s.context, true, { ...chosen, id: s.options?.find(o => sameOptions([o], [chosen]))?.id });
      }
    } else if (s.state === 'AWAITING_CLOSE') {
      throw refused(`already resolved, "${event.status}" comes too late`);
    } else if (event.status === 'need_more_info') {
      const question = event.info_request || text;
      if (!question) throw refused('need_more_info without a question');
      if (s.state !== 'AWAITING_INFO' || s.question !== question) {
        s.question = question;
        s.status = 'PROCESSING';
        await sendNeedMoreInfo(s, question);
      }
      s.dbStatus = 'in_progress';
    } else if (event.status === 'resolution_proposed') {
      if (!event.options?.length) throw refused('resolution_proposed without options');
      const options = event.options.map(o => optionOf(o, text, o.reason_code));
      if (s.state !== 'AWAITING_DECISION' || !sameOptions(s.options, options)) await sendResolutionProposed(s, options, text);
    } else {
      throw refused(`unknown complaint status "${event.status}"`);
    }
    s.revision++;
    s.processed.add(event.event_id);
    await persist(s);
  });

  const get = (context, tenant, issueId) => sessions.get(keyFor(context, tenant, issueId));
  const status = async (context, tenant, issueId) => {
    const key = keyFor(context, tenant, issueId);
    return serialize(key, async () => {
      let s = live ? await load(tenant, issueId) : sessions.get(key);
      if (live && s?.context.bap_id !== context.bap_id) s = null;
      if (s) await emit(s, context, false, 'on_issue_status', live ? s.extra : {});
      if (s && live) await persist(s);
      return Boolean(s);
    });
  };
  return { handle, get, status, ...(live ? { resume } : {}) };
};
module.exports = { createIgm2Workflow };
