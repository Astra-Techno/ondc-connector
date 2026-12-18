const crypto = require('crypto');

const sha = value => crypto.createHash('sha256').update(String(value)).digest();

// Guards operator-only routes. With no ADMIN_TOKEN set the routes stay closed.
const requireAdmin = (req, res, next) => {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return res.status(404).json({ error: 'Route not found' });
  if (!crypto.timingSafeEqual(sha(req.get('x-admin-token') || ''), sha(expected))) {
    return res.status(401).json({ error: 'Admin token required' });
  }
  next();
};

module.exports = { requireAdmin };
