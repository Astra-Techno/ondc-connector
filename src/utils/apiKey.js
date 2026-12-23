const crypto = require('crypto');

// The database holds only this hash and the first characters (key_prefix) for display
const hashApiKey = key => crypto.createHash('sha256').update(key).digest('hex');
const apiKeyPrefix = key => key.slice(0, 12);

module.exports = { hashApiKey, apiKeyPrefix };
