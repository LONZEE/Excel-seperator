# Pump Nation admin reporting

Private Node/Express app with two admin-only pages:

- **Payroll workspace:** preserves Excel/CSV upload, trainer commissions, filtering, ZIP splitting, summary export, and existing Google Sheets integration.
- **iPOSpays reports:** closed-batch card/cash transaction details by inclusive **batch date**, batch totals, and Excel export.

Sign-in requires an explicitly provisioned admin email/password **and** Google Authenticator (TOTP). There is no public signup. This initial version supports one admin, one configured TPN, and one server instance.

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

Open http://localhost:3000. First sign-in shows an Authenticator QR code; enrollment is completed only after verifying a code. Save the ten single-use recovery codes when displayed. Thereafter use your password plus an Authenticator code or recovery code.

Sessions expire after 30 minutes idle or eight hours from verification. Password-only sessions expire after five minutes and cannot access reports, exports, payroll, or its upload endpoints. Password/MFA attempts and reporting calls are rate-limited. Responses are not cached; modifying requests require the configured origin and a session-bound request token.

### Recovery / maintenance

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

## Deploy on Render (recommended)

Use a **Node Web Service**, not a Static Site. A paid instance with a persistent disk is required for this SQLite-backed version; an ephemeral/free filesystem would lose the admin and sessions on redeploy. See [Render persistent disks](https://render.com/docs/disks).

1. Connect the repository to a new Node Web Service.
2. Select Node 24 (for example `NODE_VERSION=24`) and set build command `npm ci`, start command `npm start`, and health-check path `/health`.
3. Attach a persistent disk at the host's mount path (for example Render's `/var/data`). Set `DATA_DIR` to that exact mount path. Keep a single service instance.
4. Set `NODE_ENV=production` and `APP_ORIGIN` to the final HTTPS origin, without a path, e.g. `https://your-service.onrender.com`.
5. Add independently generated `SESSION_SECRET` and `ENCRYPTION_KEY`, plus the private iPOSpays variables above, to Render's environment settings.
6. Deploy, then use Render's **Shell** to provision the admin with `npm run admin` and privately entered `ADMIN_EMAIL`/`ADMIN_PASSWORD`. Remove bootstrap credentials afterward. Do not run admin provisioning during the build; the persistent disk is available at runtime, not build time.
7. Verify password + Authenticator enrollment, sign-out, unauthorized report rejection, then a short known batch-date range before relying on live reports.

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
