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

For local OTP and password-reset testing, explicitly set `EMAIL_TRANSPORT=console` and `NODE_ENV=development` before starting the backend. Only this transport prints message contents in the local server console. Auth routes, OTP validation, hashing, expirations and limits remain unchanged. Default transport is Brevo. Production and every other mode reject the console transport at startup and at send time. Never use production accounts or data in this mode.

```powershell
$env:EMAIL_TRANSPORT = 'console'
npm --prefix backend run dev
```

Production must use `EMAIL_TRANSPORT=brevo` (or omit it), `NODE_ENV=production`, and configured Brevo credentials/sender. Do not commit passwords or real environment files.

Checks: `npm --prefix backend run test:dev-tools`, `npm --prefix backend test`, `npm --prefix backend run test:lifecycle`, and `npm --prefix backend run test:e2e`. The browser suite uses real Chrome, ordinary login, identity-checked local fixtures, and removes its fixtures afterward. The `polish` case writes light/dark desktop/mobile captures to `docs/screenshots/ui-polish/`.
