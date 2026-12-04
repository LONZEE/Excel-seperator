const path = require('node:path');

function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const origin = new URL(env.APP_ORIGIN || 'http://localhost:3000');
  if (origin.origin !== origin.href.replace(/\/$/, '') ||
      !['http:', 'https:'].includes(origin.protocol) ||
      (production && origin.protocol !== 'https:')) {
    throw new Error('APP_ORIGIN must be an origin only, using HTTPS in production.');
  }
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 64) {
    throw new Error('Set SESSION_SECRET to at least 64 random characters.');
  }
  if (!/^[a-f0-9]{64}$/i.test(env.ENCRYPTION_KEY || '')) {
    throw new Error('Set ENCRYPTION_KEY to 32 random bytes encoded as 64 hex characters.');
  }
  const iposEnvironment = env.IPOS_ENVIRONMENT || 'production';
  if (!['production', 'sandbox'].includes(iposEnvironment)) {
    throw new Error('IPOS_ENVIRONMENT must be production or sandbox.');
  }
  return {
    production,
    origin: origin.origin,
    port: Number(env.PORT || 3000),
    dataDir: path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data')),
    sessionSecret: env.SESSION_SECRET,
    encryptionKey: Buffer.from(env.ENCRYPTION_KEY, 'hex'),
    ipos: {
      environment: iposEnvironment,
      apiKey: env.IPOS_API_KEY,
      secretKey: env.IPOS_SECRET_KEY,
      tpn: env.IPOS_TPN
    }
  };
}

module.exports = { loadConfig };
