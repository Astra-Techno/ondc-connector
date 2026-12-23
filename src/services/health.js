const { pool } = require('../config/database');
const { checkCottkart } = require('./cottkart/reachability');
const logger = require('../utils/logger');

const DB_MS = 3000;

// What GET /health adds. The route is public: words and counts only, errors go to the log.
const checkHealth = async () => {
  let timer, backlog;
  try {
    [[backlog]] = await Promise.race([
      pool.query(`SELECT
        (SELECT COUNT(*) FROM cottkart_events WHERE status IN ('received', 'processing', 'failed')) AS webhook_backlog,
        (SELECT COUNT(*) FROM cottkart_outbox WHERE status IN ('pending', 'processing')) AS outbox_backlog`),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer')), DB_MS); }),
    ]);
  } catch (e) {
    logger.error(`Health: database is down: ${e.message || e.code}`);
    return { database: 'down', cottkart: 'unknown', webhook_backlog: null, outbox_backlog: null };
  } finally {
    clearTimeout(timer);
  }
  let cottkart = 'unknown';
  try {
    const states = await checkCottkart();
    cottkart = !states.length ? 'not_configured' : states.some(s => s.code) ? 'unreachable' : 'ok';
  } catch (e) {
    logger.error(`Health: CottKart check failed: ${e.message}`);
  }
  return { database: 'ok', cottkart, ...backlog };
};

module.exports = { checkHealth };
