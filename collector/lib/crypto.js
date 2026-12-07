// AES-256-GCM encryption for integration credentials.
// Secrets are never stored in plaintext and never requested as passwords.
const crypto = require('crypto');

function getKey() {
  const k = process.env.CREDENTIALS_ENCRYPTION_KEY;
  if (!k) throw new Error('CREDENTIALS_ENCRYPTION_KEY is not set');
  return crypto.createHash('sha256').update(String(k)).digest();
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), enc.toString('base64')].join('.');
}

function decrypt(blob) {
  const [iv, tag, enc] = String(blob).split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(enc, 'base64')), decipher.final()]).toString('utf8');
}

function hint(secret) {
  const s = String(secret || '');
  if (s.length <= 6) return '***';
  return s.slice(0, 3) + '\u2026' + s.slice(-2);
}

module.exports = { encrypt, decrypt, hint };
