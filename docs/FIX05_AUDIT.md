# FIX-05 integrated regression and security audit

Audit date: 2026-12-07 (Asia/Calcutta). Branch: `fix/google-password-setup`. Starting HEAD: `47f8971f782a2c855c2e2fab05759e0f0fe10e40`. `google-password-setup-v1` already pointed to that exact commit; all previous checkpoints were preserved. No merge, push, deployment, external account action or production database access was performed.

## Verdict: CONDITIONALLY READY

Local integrated acceptance passes after the narrow fixes below. This is not deployment approval: actual Brevo/inbox delivery, real Google consent/login, deployed configuration/topology and a patched production Node runtime remain release gates. The preserved JWT, bcrypt and timing limitations require explicit security acceptance or a separately approved remediation plan.

## Audit groups

| Group | Result and evidence |
| --- | --- |
| A — Authentication/security | Passed local registration, verification, login/logout, mocked Google callback, password setup/reset, expiry, invalid/reused/superseded tokens, concurrent issuance/consumption, credential uniqueness, rollback, rate limits and generic forgot-password responses. Fixed provider-error logging and OTP expiry race. Existing JWT validity, bcrypt byte handling and timing limitations remain below. |
| B — Domain/authorization | All 51 lifecycle tests and browser domain cases pass: ownership, grant precedence, workspace membership, lifecycle restrictions, trash/restore/permanent deletion and orphan recovery. Password tests verify unchanged user ID, Google linkage, documents, workspaces and permissions. |
| C — Editor/realtime | All 180 frontend tests and complete browser suite pass, including title debounce/blur/order/conflicts, dirty drafts, navigation protection, reconnect/persistence, concurrent body edits, presence, viewers, toolbar and desktop/mobile layouts. Existing binding harness's ten checks pass. No editor, CRDT or protocol implementation changed. |
| D — Isolation/readiness | Seed-test collision fixed with unique test namespaces; no existing fixture deletion. Complete suites, clean installs and production frontend build pass. Before/after database row and schema digests match exactly. Dependency findings and environment/runtime gates are below. Production console-mail restrictions are tested. |
| E — Providers | Configuration inspected only for presence/nonsecret properties. Local Brevo API key/sender and Google client ID/secret/redirect are absent. Brevo default transport is selected; local JWT secret/frontend origin are configured. Actual provider acceptance, inbox delivery and real Google login were NOT performed. Manual steps are below. |

## Final verification counts

| Command/group | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Backend `npm test` (4 configured Google + 3 unconfigured Google + 63 email/security) | 70 | 0 | 0 |
| Backend `test:password-setup` | 15 | 0 | 0 |
| Backend `test:dev-tools` | 12 | 0 | 0 |
| Backend `test:lifecycle` | 51 | 0 | 0 |
| Frontend Vitest, six files | 180 | 0 | 0 |
| Complete, unfiltered browser E2E | 52 reported checks | 0 | 0 |

Backend total: 148 tests. The browser rollup includes the ten binding checks as one reported check; these are not added again. Real provider checks are unperformed manual checks, not skipped automated tests. Earlier audit runs intentionally reproduced the logging and OTP defects, and found resend feedback and browser-fixture failures; the final complete runs pass.

`npm ci --ignore-scripts` passed in both packages. The real bcrypt flows passed afterward. Frontend lint: zero errors, nine existing warnings. Frontend production build: passed, with the existing approximately 782 KB chunk warning. Built JS contains none of the configured backend JWT/database/provider secret values; no secret-named public variables or source maps were emitted. Production is a frontend build plus backend Node entry point; there is no separate backend build script.

## Confirmed defects and changes

| Severity | Evidence/root cause | Resolution |
| --- | --- | --- |
| High | Google callback logged the complete provider exception, potentially including request credentials, authorization codes or ID tokens. Synthetic sensitive-marker regression failed on original source. No actual historical secret exposure was established. | Emit a fixed service/stage diagnostic, without the exception object; regression now passes. Operators must separately review historical application/proxy logs securely. |
| Medium | OTP expiry checked before bcrypt/transaction wait; the update could verify a now-expired OTP. A locked-transaction regression reproduced this. | Require unused status and `expires_at > clock_timestamp()` in the verification update; use database wall clock for verification time. The same regression now rejects the expired OTP. |
| Low | Referenced `INVALID_VERIFICATION_REQUEST` and `OTP_RESEND_COOLDOWN` constants were missing. | Add existing service error codes without changing status or policy. |
| Low | An earlier invalid-OTP form error hid resend cooldown feedback in the actual browser flow. | Clear stale form/field errors when starting resend; registration browser case verifies feedback and successful verification/login/logout. |
| Low, test isolation | Seed test assumed reserved fixture addresses did not already exist. | Fresh test namespace, constrained cleanup of only newly tracked IDs/emails; fixed accounts and CLI defaults preserved. |
| Low, test reliability | UI test matched a title prefix shared by another fixture; collaborative selection could select a remote cursor widget instead of text. | Assert document absence by exact resource ID; select paragraph contents and assert nonempty selection. No document/collaboration behavior changed. |

Files changed: backend seed wrapper/core, baseline utility, development-tools tests, auth repository, Google auth service, error constants, auth security tests, password-setup tests, browser harness and backend test script; frontend verification page and registration browser test; dependency manifests/locks; this report and local testing documentation. No schema, endpoint, token architecture, editor implementation or production data change.

## Dependencies and environment

- Frontend Vite 8.2.2 → 8.2.6 within the 8.2 patch branch; source-map-js 1.2.1 → 1.3.0 within its existing range. Frontend complete dependency audit: **zero findings**.
- Backend brace-expansion updated to 5.1.4 within its range. Backend production dependency audit (`--omit=dev`): **zero findings**.
- Backend complete dependency audit retains **two moderate entries**, minimatch 10.2.6 and its development-only parent nodemon 3.1.14. A fully patched minimatch is outside nodemon's declared major range. No forced override, parent downgrade or unrelated upgrade was introduced. These tools must be excluded from production installs; developer-tool remediation is deferred.
- Local Node is 24.11.0. Official Node distribution metadata lists 24.23.0 dated 2026-11-30. Test the deployment on the current patched supported Node release before approval; this audit did not change the global runtime or inspect deployed runtime.
- Local database identity is localhost:5432, `god_of_notes_lifecycle_test`, role `lifecycle_test_user`, with no transaction pooler. Production requires the existing direct/session-preserving PostgreSQL connection and one writable realtime process. Deployment topology, TLS, migrations, actual secrets and platform settings were not verified. Health is process health, not proof of database readiness.

Primary references: [Vite advisory](https://github.com/advisories/GHSA-587h-7wmj-h5pm), [source-map-js advisory](https://github.com/advisories/GHSA-68fv-2mgg-jv7q), [minimatch DoS](https://github.com/advisories/GHSA-g3hv-75wg-m249), [minimatch escaping](https://github.com/advisories/GHSA-c859-jr93-m5j4), [official Node releases](https://nodejs.org/dist/index.json). Audit results describe the installed dependency graphs, not future vulnerability guarantees.

## Database baseline

The baseline helper enforces dedicated local identity and uses a read-only repeatable-read transaction. Its private temporary manifest contains only per-table counts/digests and a schema digest, never row values. Final comparison reports `unchanged: true` for every full-row digest and the schema digest, not only counts.

| Table | Before | After |
| --- | ---: | ---: |
| users | 3 | 3 |
| password_credentials | 3 | 3 |
| google_accounts | 0 | 0 |
| email_verifications | 0 | 0 |
| password_resets | 0 | 0 |
| documents | 5 | 5 |
| document_permissions | 1 | 1 |
| workspaces | 2 | 2 |
| workspace_members | 5 | 5 |
| workspace_documents | 3 | 3 |

Existing accounts, password hashes, ownership and resource content match the original baseline. Only new tracked test fixtures were removed. Database transaction counters naturally advance and are not application-row changes. Production data was not inspected or modified.

## Preserved limitations and deferred decisions

- **Medium — sessions:** Password reset does not revoke issued JWTs or connected sessions. Logout clears the browser cookie; copied JWTs retain their normal expiry (default 15 minutes, configurable). No server revocation/session redesign was authorized.
- **Medium — bcrypt:** Existing rules count 8–72 JavaScript characters; bcrypt uses only the first 72 UTF-8 bytes. A synthetic 73-byte multibyte password passed validation and matched another value differing only after byte 72. Changing password policy needs a compatibility decision; it was not silently changed.
- **Enumeration/timing:** Forgot-password bodies/statuses are generic for nonexistent/unverified accounts and delivery failure, but eligible requests wait for provider delivery and timing is distinguishable. Existing login/registration statuses also disclose account state. There is no claim of global account-enumeration resistance or constant-time execution.
- Existing expected-title comparison has the documented ABA limitation (A→B→A). No persisted revision or migration was added. Existing single-process realtime semantics remain.
- Application reset logs are redacted and Google diagnostics are now bounded. Development OTP console output is deliberately available only in explicit development mode; production rejects it. Historical logs, proxy access logs and browser history may contain bearer links and require operational handling/redaction. No production log review was authorized.
- Nine existing lint warnings, the build chunk warning, development-only moderate dependency entries and historical documentation drift remain. None was concealed as a clean lint/security certification.

## Exact real-provider verification procedure — prepared, NOT executed

Obtain approval for dedicated test mailboxes and external account actions before starting. Never paste passwords, reset URLs, token-bearing query strings, cookies, secrets or full provider payloads into logs/screenshots/reports.

1. Confirm the deployed canonical origins with the operator. Repository examples use frontend `https://god-of-notes.vercel.app` and API `https://god-of-notes-api.onrender.com`; these are examples to confirm, not evidence of deployed state. Verify production mode, canonical HTTPS frontend URL, correct CORS/cookie settings, database/schema readiness, session-preserving database connection, single writable realtime instance, current patched Node and production-only dependency install.
2. In the provider/backend dashboards, check only presence/configuration: backend-only Brevo API key, verified/authenticated sender and sending domain, transactional sending enabled, outbound HTTPS available; Google web-client ID/secret and exact callback `https://god-of-notes-api.onrender.com/api/auth/google/callback` (replace origin if canonical origin differs), consent/test-user or published-app eligibility. Never expose secret values. See [Brevo sending](https://developers.brevo.com/docs/send-a-transactional-email), [sender/domain setup](https://developers.brevo.com/docs/getting-started-with-senders-and-domains), and [Google web-server OAuth](https://developers.google.com/identity/protocols/oauth2/web-server).
3. With an approved Google-only test identity, perform real Google login. Record only its user ID from the existing account response and approved document/workspace IDs/roles. Confirm no password credential existed using approved administrative inspection, without dumping credentials or unrelated data.
4. Use account-menu **Set or reset password**. Request one link to the approved mailbox; confirm generic UI response. Separately record (a) Brevo accepted the message and (b) actual inbox/spam receipt. Provider acceptance alone is not delivery. Check the link uses the canonical frontend reset route and expiry, without recording its bearer token.
5. Open within the existing 15-minute reset lifetime. Verify empty/mismatch/weak-password validation; establish a strong ASCII password of at most 72 UTF-8 bytes for this acceptance run. Confirm success and reject link reuse. Confirm unchanged user ID, Google linkage and approved resource access. Sign out, log in using the password, compare identity/access; sign out and perform real Google login again, compare identity/access.
6. For an approved existing password account, repeat request/reset/login. Request two links within configured limits and verify the earlier link is superseded. For expiry, wait past the real lifetime; do not alter production timestamps. Exercise invalid links without submitting captured bearer material to third parties. Respect current forgot-password limit (3/15 minutes) and reset limit (5/15 minutes); avoid locking out genuine users.
7. Verify forgot-password from the unauthenticated login page and the authenticated account menu, including loading/success/failure and mobile layout. Check production application/proxy logging redacts token query strings. Record only pass/fail, timestamps, provider message IDs where safe, and sanitized screenshots. Existing JWT validity after reset is an acknowledged limitation, not proof of revocation.

All automated mail tests intercepted Brevo HTTP requests; Google identity verification was mocked. They exercised real local application routing, cookies, bcrypt and database transactions, but establish neither real sender delivery nor real Google consent/identity validity. No email or external account action was performed by this audit.

## Commits and stop boundary

Reviewable commits:

- `0488540`: safe fixture isolation and read-only baselines.
- `f49f2c8`: narrow authentication/security fixes and regression coverage.
- `87dee01`: compatible dependency security patches.
- The documentation commit containing this report is identified in the delivered audit.

All rollback tags remain intact. Work stops at FIX-05 pending approval for FIX-06; no merge, push or deployment is authorized.
