const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const ADMIN_SETUP_TOKEN_HASH_SETTING = '_admin_setup_token_hash';
const ADMIN_SETUP_TOKEN_CREATED_AT_SETTING = '_admin_setup_token_created_at';
const ADMIN_SETUP_TOKEN_TTL_MS = 60 * 60 * 1000;

function generateAdminSetupToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashAdminSetupToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function verifyAdminSetupToken(token, expectedHash, createdAt, options = {}) {
  const value = String(token || '').trim();
  const storedHash = String(expectedHash || '').trim().toLowerCase();
  const created = Number(createdAt);
  const now = Number(options.now || Date.now());
  const ttlMs = Number(options.ttlMs || ADMIN_SETUP_TOKEN_TTL_MS);
  if (!value || !/^[a-f0-9]{64}$/.test(storedHash) || !Number.isFinite(created)) return false;
  if (created > now + 60 * 1000 || now - created > ttlMs) return false;

  const actual = Buffer.from(hashAdminSetupToken(value), 'hex');
  const expected = Buffer.from(storedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function isInsecureDefaultAdmin(admin = {}) {
  if (!admin.setup || !admin.password) return false;
  const password = String(admin.password);
  const legacyHash = crypto.createHash('sha256').update('admin').digest('hex');
  if (password === legacyHash) return true;
  if (!password.startsWith('$2')) return false;
  try { return bcrypt.compareSync('admin', password); } catch { return false; }
}

module.exports = {
  ADMIN_SETUP_TOKEN_HASH_SETTING,
  ADMIN_SETUP_TOKEN_CREATED_AT_SETTING,
  ADMIN_SETUP_TOKEN_TTL_MS,
  generateAdminSetupToken,
  hashAdminSetupToken,
  verifyAdminSetupToken,
  isInsecureDefaultAdmin,
};
