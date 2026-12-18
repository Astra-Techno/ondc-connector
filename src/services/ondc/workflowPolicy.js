// Certification decisions are local configuration, never inferred from an ACK.
const FLOWS = new Set(['prepaid', 'igm', 'igm-no-action', 'igm-rejection', 'merchant-rto']);
const getWorkflowProfile = (order) => {
  const configured = order?.workflowProfile || process.env.ONDC_WORKBENCH_FLOW || 'prepaid';
  return FLOWS.has(configured) ? configured : 'prepaid';
};
const isMerchantRto = (order) => getWorkflowProfile(order) === 'merchant-rto';
// Buyer apps that test us. Only these get simulated behaviour. Set ONDC_CERT_BAP_IDS= (empty) to allow none.
const certificationBaps = (process.env.ONDC_CERT_BAP_IDS ?? 'workbench.ondc.tech,pramaan.ondc.org,staging-automation.ondc.org')
  .split(',').concat(process.env.WORKBENCH_BAP_ID || []).map(id => id.trim()).filter(Boolean);
const isCertificationContext = context => {
  const bapId = context?.bap_id || '';
  return certificationBaps.some(id => bapId === id || bapId.startsWith(`${id}/`));
};
// How soon a complaint gets a first answer and a resolution. Sent in on_issue, given to CottKart, and stored on
// issue_grievances for igmSlaWatcher. docs/ONDC_CONTRACT.md has no complaint policy; these are the certified values.
const IGM_TIMES = { response: { duration: 'PT2H', seconds: 2 * 3600 }, resolution: { duration: 'P1D', seconds: 24 * 3600 } };
module.exports = { IGM_TIMES, FLOWS, getWorkflowProfile, isMerchantRto, isCertificationContext };
