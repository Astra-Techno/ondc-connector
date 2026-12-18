const fs = require('fs');
const path = require('path');
const { pool } = require('./database');
const logger = require('../utils/logger');

const DIR = path.join(__dirname, '..', '..', 'database', 'migrations');
// MySQL commits each DDL statement on its own, so a file that stopped halfway is run again
// from the top, so each statement adds one thing. These errors then mean "this statement was already applied".
const ALREADY_APPLIED = new Set(['ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_CANT_DROP_FIELD_OR_KEY']);

// shortcut: splits on ";" at the end of a line, so no stored procedures or triggers in these files
const statements = sql => sql.replace(/^--.*$/gm, '').split(/;\s*$/m).map(s => s.trim()).filter(Boolean);

// Applies each new file in database/migrations once, in name order. Throws on failure.
const runMigrations = async (dir = DIR) => {
  const conn = await pool.getConnection();
  try {
    const [[lock]] = await conn.query("SELECT GET_LOCK('ondc_connector_migrations', 60) AS ok");
    if (!lock.ok) throw new Error('another process is running migrations');
    await conn.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name VARCHAR(190) PRIMARY KEY, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    const [rows] = await conn.query('SELECT name FROM schema_migrations');
    const done = new Set(rows.map(r => r.name));

    for (const name of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      for (const sql of statements(fs.readFileSync(path.join(dir, name), 'utf8'))) {
        try {
          await conn.query(sql);
        } catch (e) {
          if (!ALREADY_APPLIED.has(e.code)) throw new Error(`migration ${name}: ${e.message}`);
          logger.warn(`migration ${name}: already applied, skipped: ${e.message}`);
        }
      }
      await conn.query('INSERT INTO schema_migrations (name) VALUES (?)', [name]);
      logger.info(`migration applied: ${name}`);
    }
  } finally {
    await conn.query("SELECT RELEASE_LOCK('ondc_connector_migrations')").catch(() => {});
    conn.release();
  }
};

module.exports = { runMigrations };
