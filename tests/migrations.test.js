const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { skip, resetDb } = require('./helpers/testDb');
const { pool } = require('../src/config/database');
const { runMigrations } = require('../src/config/migrations');

after(() => pool.end());

test('builds an empty database, then does nothing on the second run', { skip }, async () => {
  await resetDb(pool);
  await runMigrations();
  const [[{ first }]] = await pool.query('SELECT COUNT(*) AS first FROM schema_migrations');
  await runMigrations();
  const [[{ second }]] = await pool.query('SELECT COUNT(*) AS second FROM schema_migrations');
  assert.equal(second, first);
  await pool.query('SELECT id FROM ondc_orders LIMIT 1');
});

test('a file that failed halfway is finished on the next run', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
  const file = path.join(dir, '900_x.sql');
  fs.writeFileSync(file, 'CREATE TABLE mig_x (a INT);\nALTER TABLE mig_x ADD COLUMN b INT;\nALTER TABLE no_such_table ADD COLUMN c INT;\n');
  await assert.rejects(runMigrations(dir), /900_x\.sql/);
  fs.writeFileSync(file, 'CREATE TABLE mig_x (a INT);\nALTER TABLE mig_x ADD COLUMN b INT;\nALTER TABLE mig_x ADD COLUMN c INT;\n');
  await runMigrations(dir);
  await pool.query('SELECT a, b, c FROM mig_x');
});
