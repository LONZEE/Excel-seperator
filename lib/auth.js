const crypto = require('node:crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const OTPAuth = require('otpauth');
const QRCode = require('qrcode');
const { verifyPassword, encrypt, decrypt, totpFor } = require('./credentials');

const PENDING_MS = 5 * 60 * 1000;
const SESSION_MS = 8 * 60 * 60 * 1000;

function codeHash(code) {
  return crypto.createHash('sha256').update(code).digest('hex');
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function isAuthenticated(req) {
  return req.session.adminId === 1 && Date.now() - req.session.authenticatedAt < SESSION_MS;
}

function requireAdmin(req, res, next) {
  if (!isAuthenticated(req)) {
    return res.status(401).json({ error: 'Your admin session has expired. Please sign in.' });
  }
  next();
}

function requireCsrf(req, res, next) {
  if (!req.session.csrf || req.get('X-CSRF-Token') !== req.session.csrf) {
    return res.status(403).json({ error: 'Invalid request token. Reload the page and try again.' });
  }
  next();
}

function createAuthRouter(db, config) {
  const router = express.Router();
  const recoverySupported = config.authStorage !== 'environment';
  const dummyHash = `${'0'.repeat(32)}:${'0'.repeat(128)}`;
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many sign-in attempts. Try again in 15 minutes.' }
  });
  const mfaLimiter = rateLimit({
    windowMs: PENDING_MS, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many verification attempts. Wait five minutes and sign in again.' }
  });
  const regenerate = (req) => new Promise((resolve, reject) =>
    req.session.regenerate((error) => error ? reject(error) : resolve()));

  function pending(req, res, next) {
    if (req.session.pendingAdmin !== 1 || Date.now() - req.session.pendingAt >= PENDING_MS) {
      return res.status(401).json({ error: 'Sign in with your password again before verification.' });
    }
    next();
  }

  router.get('/session', (req, res) => {
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(32).toString('hex');
    res.json({
      authenticated: isAuthenticated(req),
      csrf: req.session.csrf,
      environment: config.ipos.environment,
      recoverySupported
    });
  });

  router.post('/login', loginLimiter, requireCsrf, asyncRoute(async (req, res) => {
    const { email, password } = req.body;
    if (typeof email !== 'string' || typeof password !== 'string' || password.length > 1024) {
      return res.status(400).json({ error: 'Enter your email and password.' });
    }
    const admin = db.prepare('SELECT * FROM admin WHERE id = 1').get();
    const valid = await verifyPassword(password, admin ? admin.password_hash : dummyHash);
    if (!admin || admin.email !== email.trim().toLowerCase() || !valid) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    await regenerate(req);
    req.session.pendingAdmin = 1;
    req.session.pendingAt = Date.now();
    req.session.csrf = crypto.randomBytes(32).toString('hex');
    req.session.cookie.maxAge = PENDING_MS;
    res.json({ enrollmentRequired: !admin.totp_secret, csrf: req.session.csrf });
  }));

  router.get('/enrollment', pending, asyncRoute(async (req, res) => {
    if (!recoverySupported) {
      return res.status(409).json({ error: 'Authenticator is provisioned privately. Contact the administrator for a manual reset.' });
    }
    const admin = db.prepare('SELECT * FROM admin WHERE id = 1').get();
    if (admin.totp_secret) {
      return res.status(409).json({ error: 'Authenticator is already enrolled.' });
    }
    if (!req.session.enrollmentSecret) {
      req.session.enrollmentSecret = encrypt(new OTPAuth.Secret({ size: 20 }).base32, config.encryptionKey);
    }
    const secret = decrypt(req.session.enrollmentSecret, config.encryptionKey);
    const qrCode = await QRCode.toDataURL(totpFor(secret, admin.email).toString());
    res.json({ secret, qrCode });
  }));

  router.post('/verify', mfaLimiter, pending, requireCsrf, asyncRoute(async (req, res) => {
    const admin = db.prepare('SELECT * FROM admin WHERE id = 1').get();
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    let recoveryCodes;
    let verified = false;
    const encryptedSecret = admin.totp_secret || req.session.enrollmentSecret;
    if (encryptedSecret && /^\d{6}$/.test(code)) {
      const totp = totpFor(decrypt(encryptedSecret, config.encryptionKey), admin.email);
      const now = Date.now();
      const delta = totp.validate({ token: code, window: 1, timestamp: now });
      const step = Math.floor(now / 30000) + (delta === null ? 0 : delta);
      if (delta !== null) {
        const result = db.prepare(`
          UPDATE admin SET totp_secret = ?, last_totp_step = ?
          WHERE id = 1 AND last_totp_step < ?
        `).run(encryptedSecret, step, step);
        verified = result.changes === 1;
        if (verified && !admin.totp_secret && recoverySupported) {
          recoveryCodes = Array.from({ length: 10 }, () => crypto.randomBytes(16).toString('hex'));
          for (const recoveryCode of recoveryCodes) {
            db.prepare('INSERT INTO recovery_codes (hash) VALUES (?)').run(codeHash(recoveryCode));
          }
        }
      }
    } else if (recoverySupported && admin.totp_secret && /^[a-f0-9]{32}$/.test(code)) {
      verified = db.prepare('DELETE FROM recovery_codes WHERE hash = ?').run(codeHash(code)).changes === 1;
    }
    if (!verified) {
      return res.status(401).json({ error: 'Invalid or already-used code. Try a new code.' });
    }
    await regenerate(req);
    req.session.adminId = 1;
    req.session.authenticatedAt = Date.now();
    req.session.csrf = crypto.randomBytes(32).toString('hex');
    req.session.cookie.maxAge = 30 * 60 * 1000;
    res.json({ authenticated: true, csrf: req.session.csrf, recoveryCodes });
  }));

  router.post('/logout', requireCsrf, asyncRoute(async (req, res) => {
    await new Promise((resolve, reject) =>
      req.session.destroy((error) => error ? reject(error) : resolve()));
    res.clearCookie('admin.sid', { path: '/', httpOnly: true, sameSite: 'strict', secure: config.production });
    res.json({ signedOut: true });
  }));

  return router;
}

module.exports = {
  createAuthRouter, requireAdmin, requireCsrf, isAuthenticated, asyncRoute
};
