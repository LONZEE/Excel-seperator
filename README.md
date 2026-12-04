# Pump Nation admin reporting

Private Node/Express app with two admin-only pages:

- **Payroll workspace:** preserves Excel/CSV upload, trainer commissions, filtering, ZIP splitting, summary export, and existing Google Sheets integration.
- **iPOSpays reports:** closed-batch card/cash transaction details by inclusive **batch date**, batch totals, and Excel export.

Sign-in requires an explicitly provisioned admin email/password **and** Google Authenticator (TOTP). There is no public signup. This initial version supports one admin, one configured TPN, and one server instance. Render Free uses private environment-provisioned credentials; local or paid-disk hosting can use persistent SQLite enrollment and recovery codes.

## Local setup

Requires Node.js 24 or newer. In PowerShell:

```powershell
npm ci
Copy-Item .env.example .env
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Put the first generated value in `SESSION_SECRET` and the second in `ENCRYPTION_KEY` in your private `.env`. Never commit these values. The session secret signs cookies; the encryption key protects Authenticator secrets. Keep both stable across restarts.

Provision the admin using private environment variables. This PowerShell example avoids putting the password in command history:

```powershell
$env:ADMIN_EMAIL = Read-Host 'Admin email'
$securePassword = Read-Host 'Admin password (at least 14 characters)' -AsSecureString
$env:ADMIN_PASSWORD = [System.Net.NetworkCredential]::new('', $securePassword).Password
try { npm run admin } finally { Remove-Item Env:\ADMIN_PASSWORD; Remove-Item Env:\ADMIN_EMAIL }
npm start
```

Open http://localhost:3000. In this default SQLite mode, first sign-in shows an Authenticator QR code; enrollment is completed only after verifying a code. Save the ten single-use recovery codes when displayed. Thereafter use your password plus an Authenticator code or recovery code.

Sessions expire after 30 minutes idle or eight hours from verification. Password-only sessions expire after five minutes and cannot access reports, exports, payroll, or its upload endpoints. Password/MFA attempts and reporting calls are rate-limited. Responses are not cached; modifying requests require the configured origin and a session-bound request token.

### SQLite recovery / maintenance

Run these commands **only in a trusted server shell** with access to the same environment and persistent data:

- `npm run admin -- --reset-mfa`: revokes all sessions and recovery codes; requires enrollment at the next password sign-in.
- `npm run admin -- --reset-password`: explicitly replaces the admin email/password using `ADMIN_EMAIL` and `ADMIN_PASSWORD`, preserving MFA and revoking sessions.

Keep the server clock synchronized for TOTP. Back up the entire private data directory and encryption key securely. Anyone with server-shell access or these backups can bypass/reprovision the admin. There is intentionally no public password-reset or MFA-reset endpoint.

## iPOSpays production reporting

The selected environment is **production**, with **read-only reporting operations only**. Configure these privately on the host:

```text
IPOS_ENVIRONMENT=production
IPOS_API_KEY=<your merchant reporting API key>
IPOS_SECRET_KEY=<your secret key>
IPOS_TPN=<your terminal profile number>
```

Keys are generated in the iPOSpays portal under **Settings > Merchant Keys/Ecom Token** using an authorized ISO, Agent Office, or Merchant Admin account. Confirm reporting access with iPOSpays. Do not put keys in frontend JavaScript or source control. Missing configuration produces an explicit setup error; reports never fall back to demo data.

The backend uses only these documented operations:

- [Generate token](https://docs.ipospays.com/batch-report/api-docs/generateAuthToken): `POST https://auth.ipospays.com/v1/authenticate-token`, with `apiKey`, `secretKey`, and `jwtTokenExpiryMinutes` headers.
- [Reports by TPN and batch date](https://docs.ipospays.com/batch-report/api-docs/by-tpn-date/post): `POST https://payment.ipospays.com/api/v1/batch-report`, with the generated `token` header and `{merchantId, batchDate}` body.

To switch to sandbox, set `IPOS_ENVIRONMENT=sandbox`, replace the API key, secret key and TPN with sandbox values, then restart. Both hosts automatically change from `.com` to `.tech`.

### Reporting boundaries

- Queries use **batch date**, not individual transaction dates, and include only closed batches. Open/unsettled, declined, or other transactions absent from those batches are not covered.
- Up to 31 inclusive batch dates and 50,000 detail rows per request. Any failed date aborts the whole report; no partial success is shown.
- Card and documented cash details are itemized. Alternative-payment details are not defined by the linked schema, so any alternative payments are explicitly disclosed as included in provider totals but excluded from the detail table.
- Totals are the provider's batch totals, not a naive sum of signed/void/refund detail amounts. Monetary values retain API-supplied units; currency/conversion is not inferred. Confirm actual units and response shape with your merchant account before using reports for accounting.
- The screen previews up to 500 detail rows. Excel includes all returned detail rows, batch summaries, and coverage notes. Export refreshes the same dates; it can differ from an earlier preview if upstream data changes.
- Full account/card data, processor configuration, credentials and upstream tokens are not returned to the browser. Reports are fetched on demand, not saved in the app database.

## Deploy on Render Free (no other provider)

Use a **Free Node Web Service**, not a Static Site. Do not attach a paid disk or database. Free service files disappear on restart/sleep, so `AUTH_STORAGE=environment` loads the admin from private Render environment settings and keeps **only temporary sessions/replay state in memory**. No account data is written to the filesystem.

1. Connect this repository, branch `main`, to a new Node Web Service. Choose **Free**, keep one instance, set build command `npm ci`, start command `npm start`, and health-check path `/health`.
2. Note the final service URL (for example `https://your-service.onrender.com`). On **your own computer**, in an interactive terminal in this repository, run:

   ```powershell
   npm run setup:render
   ```

3. Enter the final URL, admin email, and a password of at least 14 characters. Password/code entry is hidden. Open the local HTML file named by the tool privately, scan its QR code using Google Authenticator, and verify a code in the terminal. The QR file is automatically deleted when setup finishes; close its browser tab too.
4. The tool creates the git-ignored **`.env.render`** containing `NODE_VERSION=24`, `NODE_ENV=production`, `AUTH_STORAGE=environment`, `APP_ORIGIN`, independently generated session/encryption keys, admin email, password hash, and encrypted Authenticator secret. **Do not paste this file into chat, publish it, or commit it.**
5. In Render's environment configuration, choose **Add from .env** and import the file contents privately yourself. Do not add a plaintext `ADMIN_PASSWORD`. Add your iPOSpays variables privately as described above; until configured, reports show an explicit setup error.
6. Deploy/redeploy, open the live URL, and verify password + Authenticator sign-in, sign-out, and unauthorized report rejection. Keep a secure backup of the private settings, then remove the local `.env.render` copy. If the service URL changes, update `APP_ORIGIN`.

**Free-mode trade-offs:** Restarts/redeploys/sleep revoke every session but do not change the configured admin or Authenticator account. Rate limits and the used-TOTP-step counter also reset, so replay prevention is only within one running process. There are **no recovery codes or browser-based enrollment/reset** in this mode. If you lose your password or Authenticator, securely remove/back up the old local `.env.render`, rerun private setup, and replace the entire generated environment set in Render. Regenerating keys invalidates existing sessions. Do not use `npm run admin` to modify an environment-managed account.

Render Free sleeps after 15 idle minutes and can take about a minute to wake up. It has monthly usage quotas and is not intended for dependable production workloads. Keep usage within free allowances; Free compute is not a guarantee against workspace-level bandwidth/build overages if you have billing enabled. Do not upgrade plans or add paid resources; review available workspace spend controls. See [Render Free limitations](https://render.com/docs/free). Render's free Postgres expires after 30 days and is deliberately **not used**.

### Optional paid persistent-disk mode

For persistent sessions, browser enrollment and one-time recovery codes, use a paid instance with [persistent disk](https://render.com/docs/disks). Set `AUTH_STORAGE=sqlite`, `DATA_DIR` to the disk's exact mount path, `NODE_VERSION=24`, `NODE_ENV=production`, the correct HTTPS `APP_ORIGIN`, and independently generated `SESSION_SECRET`/`ENCRYPTION_KEY`. Provision the admin using `npm run admin` in the trusted runtime shell with private `ADMIN_EMAIL`/`ADMIN_PASSWORD`, then remove the bootstrap password. Do not provision during build; persistent disks are available at runtime only.

Production cookies are HTTPS-only. Production assumes one trusted reverse proxy (Render). Adjust proxy trust before using a different network topology; never expose this configuration directly behind untrusted proxies.

### Retire GitHub Pages

GitHub Pages cannot enforce server-side admin access. The root entry is now only a migration notice; the manual Pages workflow publishes **only that notice**, not the server source or app.

**Existing deployments are not automatically removed by a code change.** Disable Pages in repository **Settings > Pages**, or manually run the updated Pages workflow once to replace the old deployment with the notice. Disable any other branch-based Pages deployment too. This does not erase previously published content or credentials; rotate any secrets that were ever published.

The existing Google Sheets/public-sheet and Apps Script webhook features are preserved, but have their own permissions outside this app's login. A public sheet or publicly callable Apps Script endpoint does **not** become private because this app is protected. Review their sharing/access settings before handling sensitive payroll; do not publish confidential sheets.

## Validation

```powershell
npm test
```

Tests use temporary databases and mocked iPOSpays responses. They do not call production or require real credentials. Live response compatibility and deployment must still be verified with your authorized merchant account.

The dependency installation currently reports 12 advisories, including high and critical issues in the existing dependency tree (`npm audit`). These have not been treated as resolved by adding authentication. Review/remediate them before public production deployment; some require separate dependency migrations, including the existing XLSX dependency.
