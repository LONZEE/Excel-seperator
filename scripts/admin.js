const { loadConfig } = require('../lib/config');
const { openDatabase } = require('../lib/database');
const { hashPassword } = require('../lib/credentials');

async function main() {
  const config = loadConfig();
  if (config.authStorage === 'environment') {
    throw new Error('Environment-managed credentials cannot be changed here. Run npm run setup:render privately and replace the Render environment settings.');
  }
  const db = openDatabase(config.dataDir);
  try {
    if (process.argv.includes('--reset-mfa')) {
      const result = db.prepare('UPDATE admin SET totp_secret = NULL, last_totp_step = -1 WHERE id = 1').run();
      if (!result.changes) throw new Error('No admin exists. Create the admin first.');
      db.exec('DELETE FROM recovery_codes; DELETE FROM sessions;');
      console.log('Authenticator reset and all sessions revoked. Sign in to enroll again.');
      return;
    }
    const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    const password = process.env.ADMIN_PASSWORD || '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 14 || password.length > 1024) {
      throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (14-1024 characters) in your private environment.');
    }
    const existing = db.prepare('SELECT id FROM admin WHERE id = 1').get();
    if (existing && !process.argv.includes('--reset-password')) {
      throw new Error('Admin already exists. Use --reset-password to explicitly replace email/password.');
    }
    const hash = await hashPassword(password);
    db.prepare(`
      INSERT INTO admin (id, email, password_hash) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET email = excluded.email, password_hash = excluded.password_hash
    `).run(email, hash);
    db.exec('DELETE FROM sessions;');
    console.log('Admin saved and sessions revoked. Sign in; first login requires Authenticator enrollment.');
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
