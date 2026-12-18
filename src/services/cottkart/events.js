// Webhook events from CottKart: who handles what. The receiver and the worker are in inbox.js.
// A handler gets (data, { tenantId, event_id, event, occurred_at, entity_updated_at }) and throws to be retried.
const handlers = new Map();
const onEvent = (name, handler) => handlers.set(name, handler);
const handlerFor = name => handlers.get(name) || null;

// Waiting time before each retry; after the last one we give up
const RETRY_MINUTES = [1, 5, 15, 60, 360];
// For a failure no retry can fix: the event goes to 'dead' at once instead of holding back later ones for hours
const permanentError = message => Object.assign(new Error(message), { permanent: true });

module.exports = { onEvent, handlerFor, RETRY_MINUTES, permanentError };
