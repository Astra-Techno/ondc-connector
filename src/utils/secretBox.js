const crypto = require('crypto');

// Encrypts settings stored in the database. APP_ENC_KEY: 32 random bytes as 64 hex characters.
const key = () => {
  const hex = process.env.APP_ENC_KEY || '';
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('APP_ENC_KEY must be 64 hex characters');
  return Buffer.from(hex, 'hex');
};

const encrypt = text => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map(b => b.toString('base64')).join('.');
};

const decrypt = box => {
  const [iv, tag, body] = String(box).split('.').map(p => Buffer.from(p, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
};

module.exports = { encrypt, decrypt };
