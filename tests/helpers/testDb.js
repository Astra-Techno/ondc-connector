// Database tests run only when TEST_DB_NAME names an empty local database:
//   TEST_DB_NAME=ondc_test DB_HOST=127.0.0.1 DB_USER=root npm test
// Must be required before anything that loads src/config/database.
const name = process.env.TEST_DB_NAME;
if (name && !/test/.test(name)) throw new Error('TEST_DB_NAME must contain "test"');
if (name) process.env.DB_NAME = name;
process.env.NODE_ENV = 'test';

const skip = name ? false : 'set TEST_DB_NAME to run';

const resetDb = async pool => {
  const conn = await pool.getConnection();
  await conn.query('SET FOREIGN_KEY_CHECKS = 0');
  const [tables] = await conn.query('SELECT TABLE_NAME AS t FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ?', [name]);
  for (const { t } of tables) await conn.query(`DROP TABLE \`${name}\`.\`${t}\``);
  await conn.query('SET FOREIGN_KEY_CHECKS = 1');
  conn.release();
};

module.exports = { skip, resetDb };
