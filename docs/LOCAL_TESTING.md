# Local UI and authentication testing

Start from an already migrated dedicated local database. The seed refuses all targets except localhost/127.0.0.1:5432, database `god_of_notes_lifecycle_test`, role `lifecycle_test_user`, and verifies the connected database, role, server address and port before writes. Connection overrides are rejected. No production database should be used.

From the repository root in PowerShell:

```powershell
$env:NODE_ENV = 'development'
$env:DATABASE_URL = 'postgresql://lifecycle_test_user:YOUR_LOCAL_DB_PASSWORD@localhost:5432/god_of_notes_lifecycle_test'
$env:TEST_USER_PASSWORD = Read-Host 'Local test account password (12+ characters, at most 72 bytes)'
npm --prefix backend run seed:test-users
Remove-Item Env:TEST_USER_PASSWORD
```

Creates verified `owner@example.test`, `editor@example.test`, and `viewer@example.test` accounts with bcrypt cost 12 password hashes. Usernames are `local_test_owner`, `local_test_editor`, and `local_test_viewer`. All accounts have ordinary permissions; names do not confer roles. Repeating the command preserves existing accounts, IDs and passwords. Username/address conflicts fail transactionally. This script never runs during startup or deployment.

For local OTP testing, explicitly set `EMAIL_TRANSPORT=console` and `NODE_ENV=development` before starting the backend. This transport prints development OTP messages, but password-reset links and tokens are always redacted. Use the intercepted-email password tests below for reset/setup flows. Auth routes, OTP validation, hashing, expirations and limits remain unchanged. Default transport is Brevo. Production and every other mode reject the console transport at startup and at send time. Never use production accounts or data in this mode.

```powershell
$env:EMAIL_TRANSPORT = 'console'
npm --prefix backend run dev
```

Production must use `EMAIL_TRANSPORT=brevo` (or omit it), `NODE_ENV=production`, and configured Brevo credentials/sender. Do not commit passwords or real environment files.

Checks: `npm --prefix backend run test:dev-tools`, `npm --prefix backend test`, `npm --prefix backend run test:lifecycle`, and `npm --prefix backend run test:e2e`. The browser suite uses real Chrome, ordinary login, identity-checked local fixtures, and removes its fixtures afterward. The `polish` case writes light/dark desktop/mobile captures to `docs/screenshots/ui-polish/`.

## Google-only password setup (FIX-04)

The existing `/api/auth/forgot-password` and `/api/auth/reset-password` routes now support verified accounts with no password credential, including Google-only users. Unverified and nonexistent accounts receive the same generic request response without an email. An issued email link does not create a credential. After a valid token is consumed, the same transaction inserts or updates `password_credentials` on the existing user ID; it never changes `users`, `google_accounts`, ownership, workspaces or grants.

Issuance/invalidation and consumption use the existing transaction/advisory-lock ordering. Consumption rereads and locks the token, checks the current user's verification, and atomically claims only unused tokens whose expiry is greater than the database wall clock. A unique user credential constraint prevents duplicates. Password hashing remains bcrypt cost 12; hashing occurs before the transaction to avoid holding the shared lock during bcrypt. Any credential-write failure rolls back token consumption. Successful resets invalidate other outstanding tokens. Multiple requested emails can arrive out of order; only the last issued link remains usable.

Run these sequentially against the dedicated local database; do not delete reserved fixture accounts to satisfy a seed-test precondition:

```powershell
npm --prefix backend test
npm --prefix backend run test:password-setup
npm --prefix backend run test:lifecycle
$env:E2E_CASES = 'passwordsetup'
npm --prefix backend run test:e2e
Remove-Item Env:E2E_CASES
```

The password suite verifies database identity on every checkout and removes only tracked, freshly created UUID fixtures. It covers initial credential creation, native-password resets, both login paths, invalid/expired/reused/superseded tokens, concurrency, eligibility changes, rollback, mail failures and unchanged data/permissions. Browser checks exercise existing pages while signed in and signed out, loading/validation/success/failure, the account-menu action and responsive layouts. Password fields and reset-token inputs are masked in screenshots under `docs/screenshots/password-setup/`.

When rerunning earlier UI cases, `E2E_TITLE_ARTIFACT_ROOT` and `E2E_EDITOR_SCREENSHOTS` can point to temporary output directories to keep the approved editor screenshots unchanged. The password-length rules themselves are unchanged; the missing `INVALID_PASSWORD` constant was added so backend validation returns the error code already understood by the frontend.

**Test boundaries:** These tests intercept the outbound Brevo HTTP request and mock Google identity verification. Local OAuth state/callback handling, HttpOnly cookies, reset tokens, bcrypt and database operations are real. They do not send mail or contact Google/Brevo. Provider acceptance is not inbox delivery. Real Brevo sender configuration, provider delivery, inbox/spam placement and real Google consent/identity verification remain separate, unverified operational checks. The complete `test:dev-tools` suite now uses fresh namespaced accounts and removes only its tracked fixtures. Run all 12 tests even when reserved fixture accounts already exist; never delete existing accounts to satisfy a test.

**Preserved security limitations:** Password resets do not revoke existing JWTs, cookies or connected sessions; those retain their existing expiry/logout/deletion behavior (JWT default 15 minutes, configurable). This phase adds no session table or token-version mechanism. Existing password rules remain 8–72 JavaScript characters with bcrypt's byte-limit behavior unchanged. Generic request bodies/statuses cover nonexistent/unverified accounts and mail failures; response timing is not made constant. Reset URLs remain bearer links in email and browser history, so hosting/proxy access logs must redact token query parameters; application logs and development console output never print reset tokens or passwords. A successful intercepted test is not evidence of real inbox delivery.

The working branch is `fix/google-password-setup`, based on `editor-refinement-v1` (`7b7ccc0`). Prior rollback tags are preserved. No new endpoint, table, migration or editor/collaboration implementation is part of this phase; no merge, push or deployment is authorized here.

## Integrated audit (FIX-05)

See [the final audit](FIX05_AUDIT.md) for results, limitations and the unperformed real-provider checklist. Set a temporary artifact root before running the complete browser suite to preserve approved screenshots and unrelated untracked files:

```powershell
$env:E2E_ARTIFACT_ROOT = Join-Path $env:TEMP ('god-notes-audit-' + [guid]::NewGuid().ToString('N'))
Remove-Item Env:E2E_CASES -ErrorAction SilentlyContinue
npm --prefix backend run test:e2e
```

For a read-only database baseline, run these from `backend`, with the existing dedicated local environment configured. Capture before tests, compare after all fixture cleanup, and keep the manifest outside Git. The helper refuses other database identities, never prints row contents, and compares full-row and schema digests as well as counts.

```powershell
$auditManifest = Join-Path $env:TEMP ('god-notes-baseline-' + [guid]::NewGuid().ToString('N') + '.json')
node scripts/audit-baseline.mjs capture $auditManifest
# Run local suites sequentially; do not share their database with concurrent suites.
node scripts/audit-baseline.mjs compare $auditManifest
```
