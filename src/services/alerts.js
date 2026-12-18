const logger = require('../utils/logger');

const ONCE_PER_MS = 60 * 60 * 1000;
// shortcut: kept in memory, so a restart may repeat an alert; store it in the database if that gets noisy
const lastSent = new Map();

// Tells a person that something needs attention: always the error log, and ALERT_WEBHOOK_URL when it is set
// (Slack, Google Chat and Mattermost take this format), at most once per hour for the same key. Never throws.
// The message leaves our server: ids and counts only, no buyer data.
// Returns true when the message is out, false when it was held back or could not be delivered.
const alert = async (key, message) => {
  logger.error(`ALERT ${key}: ${message}`);
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return true;
  if (Date.now() - (lastSent.get(key) ?? -Infinity) < ONCE_PER_MS) return false;
  lastSent.set(key, Date.now());
  let problem;
  try {
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `[ONDC connector] ${message}` }), signal: AbortSignal.timeout(5000),
    });
    if (res.ok) return true;
    problem = `HTTP ${res.status}`;
  } catch (e) {
    problem = e.name; // the message can contain the URL, which is a secret
  }
  lastSent.delete(key); // nothing arrived, so the next call may try again
  logger.error(`Alert ${key} could not be delivered: ${problem}`);
  return false;
};

module.exports = { alert };
