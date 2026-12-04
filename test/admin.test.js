const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const XLSX = require('xlsx');
const { createApp } = require('../server');
const { loadConfig } = require('../lib/config');
const { openAppDatabase } = require('../lib/database');
const { hashPassword, totpFor, encrypt } = require('../lib/credentials');
const { createReportService, reportWorkbook, dateRange } = require('../lib/reports');

const password = 'test-only-password-with-enough-length';
const ipos = { environment: 'production', apiKey: 'test-key', secretKey: 'test-secret', tpn: 'test-tpn' };

function batch(overrides = {}) {
  return {
    batch_number: 'B1', batch_status: 'closed', total_transactions: 1,
    batch_total: 12.5, total_tip: 2, total_fee: 0.5,
    batch_profiles: [{
      profile_name: 'Card', transaction_no: 1,
      batch_details: [{
        transactionId: 'T1', posRequestDate: '2026-12-01', posRequestTime: '12:00',
        type: 'Sale', externalRefId: '=NOT_A_FORMULA()', account: 'DO-NOT-EXPOSE',
        amount: 12.5, tipAmount: 2, feeAmount: 0.5, voidFlag: 'N'
      }]
    }],
    cash_payment: { cash_txn_count: 0, data: [] },
    alter_payments: { alter_txn_count: 0 },
    ...overrides
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function mockIpos(calls = []) {
  return async (url, options) => {
    calls.push({ url, options });
    return url.includes('authenticate-token')
      ? jsonResponse({ responseCode: '00', token: 'test-token' })
      : jsonResponse([batch()]);
  };
}

async function fixture(t, environmentManaged = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-tool-test-'));
  const encryptionKey = crypto.randomBytes(32);
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const passwordHash = await hashPassword(password);
  const config = loadConfig({
    SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
    ENCRYPTION_KEY: encryptionKey.toString('hex'),
    DATA_DIR: dir,
    ...(environmentManaged ? {
      AUTH_STORAGE: 'environment', ADMIN_EMAIL: 'admin@example.test',
      ADMIN_PASSWORD_HASH: passwordHash, ADMIN_TOTP_SECRET: encrypt(secret, encryptionKey)
    } : {})
  });
  config.ipos = ipos;
  let db = openAppDatabase(config);
  if (!environmentManaged) {
    db.prepare('INSERT INTO admin (id, email, password_hash) VALUES (1, ?, ?)')
      .run('admin@example.test', passwordHash);
  }
  let server;
  let base;
  async function start() {
    server = createApp(config, db, { fetch: mockIpos() }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
  }
  await start();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(dir, { recursive: true });
  });
  function client() {
    let cookie = '';
    let csrf = '';
    return async (route, body, extraHeaders = {}) => {
      const response = await fetch(`${base}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'manual',
        headers: {
          Cookie: cookie, Origin: config.origin, 'Content-Type': 'application/json',
          'X-CSRF-Token': csrf, ...extraHeaders
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const setCookie = response.headers.getSetCookie()[0];
      if (setCookie) cookie = setCookie.split(';')[0];
      const contentType = response.headers.get('content-type') || '';
      const data = contentType.includes('application/json') ? await response.json() : await response.arrayBuffer();
      if (data.csrf) csrf = data.csrf;
      return { status: response.status, headers: response.headers, data };
    };
  }
  return {
    client,
    dataDir: dir,
    get db() { return db; },
    async restart() {
      await new Promise((resolve) => server.close(resolve));
      db.close();
      db = openAppDatabase(config);
      await start();
    }
  };
}

test('password alone cannot access payroll, APIs or exports; enrollment, recovery and logout work', async (t) => {
  const { client, db } = await fixture(t);
  const request = client();
  for (const route of ['/', '/reports', '/index.html', '/reports.html', '/script.js', '/reports.js']) {
    const response = await request(route);
    assert.equal(response.status, 302, route);
    assert.equal(response.headers.get('location'), '/login');
  }
  assert.equal((await request('/api/reports/transactions?start=2026-12-01&end=2026-12-01&format=xlsx')).status, 401);
  assert.equal((await request('/preview', {})).status, 401);
  assert.equal((await request('/split', {})).status, 401);
  await request('/api/auth/session');
  assert.equal((await request('/api/auth/login', { email: 'admin@example.test', password: 'wrong' })).status, 401);
  assert.equal((await request('/api/auth/login', { email: 'admin@example.test', password }, { Origin: 'https://other.test' })).status, 403);
  assert.equal((await request('/api/auth/login', { email: 'admin@example.test', password }, { 'X-CSRF-Token': 'bad' })).status, 403);
  const login = await request('/api/auth/login', { email: 'admin@example.test', password });
  assert.equal(login.status, 200);
  assert.equal(login.data.enrollmentRequired, true);
  assert.equal((await request('/api/auth/session')).data.authenticated, false);
  assert.equal((await request('/api/reports/transactions')).status, 401);
  const enrollment = await request('/api/auth/enrollment');
  assert.match(enrollment.data.qrCode, /^data:image\/png;base64,/);
  const code = totpFor(enrollment.data.secret, 'admin@example.test').generate();
  const verified = await request('/api/auth/verify', { code });
  assert.equal(verified.status, 200);
  assert.equal(verified.data.recoveryCodes.length, 10);
  assert.equal((await request('/')).status, 200);
  assert.equal((await request('/reports')).status, 200);
  const report = await request('/api/reports/transactions?start=2026-12-01&end=2026-12-01');
  assert.equal(report.status, 200);
  assert.equal(report.data.transactions.length, 1);
  assert.equal(report.headers.get('cache-control'), 'no-store');
  assert.equal(report.data.transactions[0].account, undefined);
  assert.equal((await request('/api/reports/transactions?start=2026-12-01&end=2026-12-01&format=xlsx')).status, 200);
  assert.equal((await request('/api/auth/logout', {})).status, 200);
  assert.equal((await request('/api/reports/transactions')).status, 401);
  await request('/api/auth/session');
  await request('/api/auth/login', { email: 'admin@example.test', password });
  assert.equal((await request('/api/auth/enrollment')).status, 409);
  assert.equal((await request('/api/auth/verify', { code })).status, 401, 'TOTP cannot be replayed');
  const recoveryCode = verified.data.recoveryCodes[0];
  assert.equal((await request('/api/auth/verify', { code: recoveryCode })).status, 200);
  assert.equal(db.prepare('SELECT count(*) AS total FROM recovery_codes').get().total, 9);
  await request('/api/auth/logout', {});
  await request('/api/auth/session');
  await request('/api/auth/login', { email: 'admin@example.test', password });
  assert.equal((await request('/api/auth/verify', { code: recoveryCode })).status, 401, 'Recovery code is single-use');
  assert.equal((await request('/api/auth/verify', { code: verified.data.recoveryCodes[1] })).status, 200);
  const secondRequest = client();
  await secondRequest('/api/auth/session');
  await secondRequest('/api/auth/login', { email: 'admin@example.test', password });
  assert.equal((await secondRequest('/api/auth/verify', { code: verified.data.recoveryCodes[2] })).status, 200);
});

test('Render Free keeps configured admin but revokes sessions on restart and disables recovery enrollment', async (t) => {
  const state = await fixture(t, true);
  const request = state.client();
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  assert.equal((await request('/api/auth/session')).data.recoverySupported, false);
  const login = await request('/api/auth/login', { email: 'admin@example.test', password });
  assert.equal(login.data.enrollmentRequired, false);
  assert.equal((await request('/api/auth/enrollment')).status, 409);
  const code = totpFor(secret, 'admin@example.test').generate();
  const verified = await request('/api/auth/verify', { code });
  assert.equal(verified.status, 200);
  assert.equal(verified.data.recoveryCodes, undefined);
  assert.equal((await request('/reports')).status, 200);
  const recoveryCode = '0'.repeat(32);
  state.db.prepare('INSERT INTO recovery_codes (hash) VALUES (?)')
    .run(crypto.createHash('sha256').update(recoveryCode).digest('hex'));
  await request('/api/auth/logout', {});
  await request('/api/auth/session');
  await request('/api/auth/login', { email: 'admin@example.test', password });
  assert.equal((await request('/api/auth/verify', { code: recoveryCode })).status, 401);
  await state.restart();
  assert.equal((await request('/api/auth/session')).data.authenticated, false);
  assert.equal((await request('/api/reports/transactions')).status, 401);
  await request('/api/auth/login', { email: 'admin@example.test', password });
  const reauthenticated = await request('/api/auth/verify', {
    code: totpFor(secret, 'admin@example.test').generate()
  });
  assert.equal(reauthenticated.status, 200, 'same provisioned account survives restart');
  assert.deepEqual(fs.readdirSync(state.dataDir), [], 'environment mode writes no database files');
});

test('Render Free refuses incomplete or mismatched private setup instead of creating a default admin', async () => {
  const encryptionKey = crypto.randomBytes(32);
  const settings = {
    SESSION_SECRET: crypto.randomBytes(32).toString('hex'), ENCRYPTION_KEY: encryptionKey.toString('hex'),
    AUTH_STORAGE: 'environment'
  };
  assert.throws(() => loadConfig(settings), /requires valid ADMIN_EMAIL/);
  const config = loadConfig({
    ...settings, ADMIN_EMAIL: 'admin@example.test', ADMIN_PASSWORD_HASH: await hashPassword(password),
    ADMIN_TOTP_SECRET: encrypt('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', crypto.randomBytes(32))
  });
  assert.throws(() => openAppDatabase(config), /cannot be decrypted/);
});

test('pending password sessions expire and password attempts are limited', async (t) => {
  const { client, db } = await fixture(t);
  const request = client();
  await request('/api/auth/session');
  await request('/api/auth/login', { email: 'admin@example.test', password });
  const row = db.prepare('SELECT sid, data FROM sessions ORDER BY expires DESC LIMIT 1').get();
  const value = JSON.parse(row.data);
  value.pendingAt = Date.now() - 6 * 60 * 1000;
  db.prepare('UPDATE sessions SET data = ? WHERE sid = ?').run(JSON.stringify(value), row.sid);
  assert.equal((await request('/api/auth/enrollment')).status, 401);
  for (let index = 0; index < 9; index++) {
    assert.equal((await request('/api/auth/login', { email: 'admin@example.test', password: 'wrong' })).status, 401);
  }
  assert.equal((await request('/api/auth/login', { email: 'admin@example.test', password })).status, 429);
});

test('enrollment and sessions persist across restart, with absolute and idle expiration', async (t) => {
  const fixtureState = await fixture(t);
  const request = fixtureState.client();
  await request('/api/auth/session');
  await request('/api/auth/login', { email: 'admin@example.test', password });
  const enrollment = await request('/api/auth/enrollment');
  const verified = await request('/api/auth/verify', {
    code: totpFor(enrollment.data.secret, 'admin@example.test').generate()
  });
  assert.equal(verified.status, 200);
  await fixtureState.restart();
  assert.equal((await request('/api/auth/session')).data.authenticated, true);
  const admin = fixtureState.db.prepare('SELECT * FROM admin').get();
  assert.notEqual(admin.totp_secret, enrollment.data.secret);
  const row = fixtureState.db.prepare('SELECT sid, data FROM sessions').get();
  const session = JSON.parse(row.data);
  session.authenticatedAt = Date.now() - 9 * 60 * 60 * 1000;
  fixtureState.db.prepare('UPDATE sessions SET data = ? WHERE sid = ?').run(JSON.stringify(session), row.sid);
  assert.equal((await request('/api/reports/transactions')).status, 401, 'absolute expiry');
  await request('/api/auth/login', { email: 'admin@example.test', password });
  await request('/api/auth/verify', { code: verified.data.recoveryCodes[0] });
  fixtureState.db.prepare('UPDATE sessions SET expires = ?').run(Date.now() - 1);
  assert.equal((await request('/api/reports/transactions')).status, 401, 'idle expiry');
});

test('batch-date ranges, upstream errors and exports preserve report meaning', async () => {
  assert.throws(() => dateRange('2026-02-30', '2026-03-01'), /valid/);
  assert.throws(() => dateRange('2026-12-02', '2026-12-01'), /1-31/);
  assert.throws(() => dateRange('2026-10-01', '2026-11-01'), /1-31/);
  assert.equal(dateRange('2026-12-01', '2026-12-31').length, 31);
  const calls = [];
  const report = await createReportService(ipos, mockIpos(calls))('2026-12-01', '2026-12-02');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://auth.ipospays.com/v1/authenticate-token');
  assert.equal(calls[1].url, 'https://payment.ipospays.com/api/v1/batch-report');
  assert.deepEqual(JSON.parse(calls[2].options.body), { merchantId: 'test-tpn', batchDate: '2026-12-02' });
  assert.equal(report.transactions.length, 2);
  assert.equal(report.totals.amount, 25);
  assert.match(report.coverage, /not transaction date/);
  const workbook = XLSX.read(reportWorkbook(report), { type: 'buffer' });
  assert.deepEqual(workbook.SheetNames, ['Transactions', 'Batches', 'Summary']);
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets.Transactions);
  assert.equal(rows[0]['External Reference Id'], '=NOT_A_FORMULA()');
  assert.equal(workbook.Sheets.Transactions.I2.f, undefined);
  assert.equal(workbook.Sheets.Transactions.I2.t, 's');
  assert.equal(JSON.stringify(rows).includes('DO-NOT-EXPOSE'), false);
  await assert.rejects(createReportService({ environment: 'production' }, mockIpos())('2026-12-01', '2026-12-01'), /Configure/);
  await assert.rejects(createReportService(ipos, async () => jsonResponse({ responseCode: '99', token: 'bad' }))('2026-12-01', '2026-12-01'), /authentication failed/);
  let count = 0;
  await assert.rejects(createReportService(ipos, async () => {
    count++;
    if (count === 1) return jsonResponse({ responseCode: '00', token: 'token' });
    return count === 2 ? jsonResponse([batch()]) : jsonResponse({ error: 'secret upstream data' }, 500);
  })('2026-12-01', '2026-12-02'), /No partial report/);
  const alternative = await createReportService(ipos, async (url) =>
    url.includes('authenticate-token') ? jsonResponse({ responseCode: '00', token: 'token' })
      : jsonResponse([batch({ total_transactions: 3, alter_payments: { alter_txn_count: 2 } })])
  )('2026-12-01', '2026-12-01');
  assert.match(alternative.warnings[0], /2 alternative payments/);
  await assert.rejects(createReportService(ipos, async (url) =>
    url.includes('authenticate-token') ? jsonResponse({ responseCode: '00', token: 'token' })
      : jsonResponse([batch({ batch_profiles: [{ transaction_no: 2, batch_details: [] }] })])
  )('2026-12-01', '2026-12-01'), /complete card details/);
  const empty = await createReportService(ipos, async (url) =>
    url.includes('authenticate-token') ? jsonResponse({ responseCode: '00', token: 'token' }) : jsonResponse([])
  )('2026-12-01', '2026-12-01');
  assert.equal(empty.totals.transactionCount, 0);
  const emptyWorkbook = XLSX.read(reportWorkbook(empty), { type: 'buffer' });
  assert.deepEqual(XLSX.utils.sheet_to_json(emptyWorkbook.Sheets.Transactions), []);
  const cash = await createReportService(ipos, async (url) =>
    url.includes('authenticate-token') ? jsonResponse({ responseCode: '00', token: 'token' })
      : jsonResponse([batch({
        total_transactions: 2,
        cash_payment: { cash_txn_count: 1, data: [{
          transactionId: 'CASH-1', txDate: '2026-12-01', txTime: '11:00',
          txName: 'Sale', totalAmount: 5, onlyTipAmt: 0, serviceFee: 0, maskedPan: 'DO-NOT-EXPOSE'
        }] }
      })])
  )('2026-12-01', '2026-12-01');
  assert.equal(cash.transactions[1].paymentMethod, 'Cash');
  assert.equal(cash.transactions[1].amount, 5);
  assert.equal(cash.transactions[1].maskedPan, undefined);
  const oversized = batch({
    total_transactions: 50001,
    batch_profiles: [{
      profile_name: 'Card', transaction_no: 50001,
      batch_details: Array.from({ length: 50001 }, () => ({ amount: 1, tipAmount: 0, feeAmount: 0 }))
    }]
  });
  await assert.rejects(createReportService(ipos, async (url) =>
    url.includes('authenticate-token') ? jsonResponse({ responseCode: '00', token: 'token' })
      : jsonResponse([oversized])
  )('2026-12-01', '2026-12-01'), /50,000 rows/);
  oversized.total_transactions = 50000;
  oversized.batch_profiles[0].transaction_no = 50000;
  oversized.batch_profiles[0].batch_details.pop();
  const maximum = await createReportService(ipos, async (url) =>
    url.includes('authenticate-token') ? jsonResponse({ responseCode: '00', token: 'token' })
      : jsonResponse([oversized])
  )('2026-12-01', '2026-12-01');
  assert.equal(maximum.transactions.length, 50000);
});
