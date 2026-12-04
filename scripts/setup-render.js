const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Writable } = require('node:stream');
const { createInterface } = require('node:readline/promises');
const OTPAuth = require('otpauth');
const QRCode = require('qrcode');
const { hashPassword, encrypt, totpFor } = require('../lib/credentials');
const { loadConfig } = require('../lib/config');

async function main() {
  if (!process.stdin.isTTY) throw new Error('Run this setup yourself in an interactive terminal. Do not send passwords in chat.');
  const root = path.join(__dirname, '..');
  const envFile = path.join(root, '.env.render');
  const qrFile = path.join(root, 'data', 'render-authenticator.html');
  if (fs.existsSync(envFile)) {
    throw new Error('Private .env.render already exists. Back it up securely and remove it explicitly before provisioning replacement credentials.');
  }
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) process.stdout.write(chunk, encoding);
      callback();
    }
  });
  const prompt = createInterface({ input: process.stdin, output, terminal: true });
  let qrCreated = false;
  try {
    console.log('Private Render Free setup. Passwords and setup secrets are never printed.');
    const origin = (await prompt.question('Final Render URL (https://your-service.onrender.com): ')).trim();
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin.replace(/\/$/, '')) {
      throw new Error('Enter an HTTPS origin with no path or credentials.');
    }
    const email = (await prompt.question('Admin email: ')).trim().toLowerCase();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)) throw new Error('Enter a valid admin email.');
    const hidden = async (label) => {
      process.stdout.write(label);
      muted = true;
      try {
        return await prompt.question('');
      } finally {
        muted = false;
        process.stdout.write('\n');
      }
    };
    const password = await hidden('Admin password (14-1024 characters; hidden): ');
    const confirmation = await hidden('Confirm password (hidden): ');
    if (password.length < 14 || password.length > 1024 || password !== confirmation) {
      throw new Error('Passwords must match and contain 14-1024 characters.');
    }
    const secret = new OTPAuth.Secret({ size: 20 }).base32;
    const totp = totpFor(secret, email);
    const qrCode = await QRCode.toDataURL(totp.toString());
    fs.mkdirSync(path.dirname(qrFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(qrFile, `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Private Authenticator setup</title>
<body><h1>Pump Nation Admin: private setup</h1>
<p>Scan with Google Authenticator. Keep this page private and close it after verifying.</p>
<img src="${qrCode}" width="260" height="260" alt="Private Authenticator QR code">
<p>Manual setup key: <code>${secret}</code></p>
<p>Return to the terminal and enter a code. This file is deleted when setup finishes.</p></body></html>`,
    { flag: 'wx', mode: 0o600 });
    qrCreated = true;
    console.log(`Open this local file privately in your browser: ${qrFile}`);
    const code = (await hidden('Current six-digit Authenticator code (hidden): ')).trim();
    if (!/^\d{6}$/.test(code) || totp.validate({ token: code, window: 1 }) === null) {
      throw new Error('Authenticator verification failed. Run setup again and scan the new QR code.');
    }
    const key = crypto.randomBytes(32);
    const settings = {
      NODE_VERSION: '24',
      NODE_ENV: 'production',
      AUTH_STORAGE: 'environment',
      APP_ORIGIN: url.origin,
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      ENCRYPTION_KEY: key.toString('hex'),
      ADMIN_EMAIL: email,
      ADMIN_PASSWORD_HASH: await hashPassword(password),
      ADMIN_TOTP_SECRET: encrypt(secret, key),
      IPOS_ENVIRONMENT: 'production'
    };
    loadConfig(settings);
    fs.writeFileSync(envFile, Object.entries(settings).map(([name, value]) => `${name}=${value}`).join('\n') + '\n',
      { flag: 'wx', mode: 0o600 });
    console.log('Created private .env.render. Import its contents yourself using Render Add from .env.');
    console.log('Do not paste this file into chat or commit it. Store a secure backup, then remove the local copy after deployment.');
    console.log('Restarts sign everyone out. MFA recovery requires generating and importing replacement credentials.');
  } finally {
    prompt.close();
    output.end();
    if (qrCreated) fs.unlinkSync(qrFile);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
