const { pool } = require('../config/database');

// Runs the work, or skips it when it is already running, here or in another process.
// Lock names are shared by the whole MySQL server, so the database name is in it.
const withLock = async (name, work) => {
  const conn = await pool.getConnection();
  try {
    const [[{ ok }]] = await conn.query("SELECT GET_LOCK(CONCAT(DATABASE(), '.', ?), 0) AS ok", [name]);
    if (ok) await work();
  } finally {
    await conn.query("SELECT RELEASE_LOCK(CONCAT(DATABASE(), '.', ?))", [name]).catch(() => {});
    conn.release();
  }
};

module.exports = { withLock };
