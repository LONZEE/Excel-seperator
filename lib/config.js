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
  const authStorage = env.AUTH_STORAGE || 'sqlite';
  if (!['sqlite', 'environment'].includes(authStorage)) {
    throw new Error('AUTH_STORAGE must be sqlite or environment.');
  }
  let environmentAdmin;
  if (authStorage === 'environment') {
    const email = (env.ADMIN_EMAIL || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        !/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(env.ADMIN_PASSWORD_HASH || '') ||
        !/^[a-f0-9]{24}:[a-f0-9]{32}:[a-f0-9]{64}$/.test(env.ADMIN_TOTP_SECRET || '')) {
      throw new Error('Environment authentication requires valid ADMIN_EMAIL, ADMIN_PASSWORD_HASH and encrypted ADMIN_TOTP_SECRET. Run npm run setup:render privately.');
    }
    environmentAdmin = {
      email, passwordHash: env.ADMIN_PASSWORD_HASH, totpSecret: env.ADMIN_TOTP_SECRET
    };
  }
  return {
    production,
    authStorage,
    environmentAdmin,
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
