const crypto = require('node:crypto');
const { promisify } = require('node:util');
const OTPAuth = require('otpauth');

const scrypt = promisify(crypto.scrypt);

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scrypt(password, salt, 64);
  return `${salt}:${hash.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [salt, expected] = stored.split(':');
  const actual = await scrypt(password, salt, 64);
  return crypto.timingSafeEqual(actual, Buffer.from(expected, 'hex'));
}

function encrypt(value, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('hex')).join(':');
}

function decrypt(value, key) {
  const [iv, tag, encrypted] = value.split(':').map((part) => Buffer.from(part, 'hex'));
  const cipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(encrypted), cipher.final()]).toString('utf8');
}

function totpFor(secret, email) {
  return new OTPAuth.TOTP({ issuer: 'Pump Nation Admin', label: email, secret, digits: 6, period: 30 });
}

module.exports = { hashPassword, verifyPassword, encrypt, decrypt, totpFor };
