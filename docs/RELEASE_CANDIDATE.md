# Lifecycle + Brevo release candidate

Prepared locally on 2026-12-04. No production connection, push, backup or deployment was performed.

## Candidate and verification

- Branch: `release/lifecycle-brevo-rc` (the final HEAD is the release commit).
- Lifecycle checkpoint: `lifecycle-release-v1` = `b19753437011421a7075151d654a39a816db503f`.
- Brevo feature commit: `523e65642b3d7a84638c84eba159b38c6cda51f2`.
- Merge commit: `a704f46ad314cef465cd46fc08174b85d7d13489`. Both feature tips are ancestors; only dependency manifests conflicted.
- Brevo commit contains only seven intended files. Pre-existing scratch files and credentials remain excluded in its original worktree.
- Combined results: 67 backend OAuth/email tests, 48 lifecycle/socket/database tests, 152 frontend tests, 26 combined E2E checks (including the existing ten-check browser harness), all passed. Dedicated database identity and fixture cleanup verified.
- Frontend lint passes with eight existing warnings. Build passes with the existing bundle-size warning. Test-only VM-module and duplicate-Yjs-install warnings do not occur in the separately hosted browser/backend runtime.
- Local validation used Node 24.11.0. Install a currently security-patched Node 24 LTS on Render and select Node 24.x for Vercel builds.

## Dependency assessment

`npm audit --omit=dev --json` reports zero vulnerabilities for both production trees after clean, reproducible `npm ci --ignore-scripts` installs. No `audit fix --force` was used.

Backend initially reported one critical, four high and two moderate dependency entries. Frontend reported four high and one moderate. HTTP decompression DoS, Engine.IO unauthenticated DoS and WebSocket pong exhaustion were relevant to exposed request/upgrade handling. The proxy trust issue was patched even though this app currently uses hop-count trust rather than a subnet allowlist. Router SSR issues are less directly exposed in this client-only SPA, but its compatible patch also removes the affected code.

Patched versions: body-parser 2.4.0, engine.io 6.6.13, socket.io-adapter 2.5.9, proxy-addr 2.0.8, qs 6.17.1, ip-address 10.7.7, react-router/dom 7.18.5. Explicit `ws: 8.23.0` overrides retain the Socket.IO 4.8.3 protocol/API instead of accepting npm's suggested client downgrade. Socket, reconnect, cursor, persistence and browser E2E tests pass with that override. Reassess the override when upstream engine.io-client permits patched ws directly.

## Production configuration gates

No deployed account settings, production schema, mail delivery or OAuth callback were inspected remotely. These are release gates, not claims of live verification.

| Service | Required configuration |
| --- | --- |
| Brevo | Backend-only `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, optional `BREVO_SENDER_NAME`. Use a transactional HTTP API key, not an SMTP password. Verify the sender and authenticate its domain; activate transactional sending. Outbound HTTPS to `api.brevo.com:443` must work. Provider acceptance is not inbox delivery. Retire `RESEND_API_KEY`. |
| Neon | `DATABASE_URL` must use the **direct endpoint**, not a hostname containing `-pooler`, with TLS. This release uses session advisory locks and session settings across COMMIT; transaction pooling is incompatible. Pool maximum is ten. Confirm existing migrations 001-014, including nullable ownership and `orphaned_at`, are applied; do not blindly rerun migration SQL. This candidate changes no schema. |
| Render | Root directory `backend`, build `npm ci --omit=dev`, start `npm start`, health path `/api/health`, `NODE_ENV=production`, current patched Node 24, backend-only `JWT_SECRET` and `DATABASE_URL`; preserve the existing JWT secret during rollout. Use one Node process and one instance, without autoscaling or PM2 cluster workers. |
| Vercel | Root directory `frontend`, install `npm ci`, build `npm run build`, output `dist`. Set production `VITE_API_BASE_URL=https://<backend-host>/api`; optional `VITE_REALTIME_URL=https://<backend-host>` (otherwise derived). Rebuild for env changes. Existing `vercel.json` provides SPA fallback, not an API proxy. Never put secrets in VITE variables. |
| Origins/TLS | Backend `FRONTEND_URL` is the exact canonical HTTPS frontend origin, without trailing slash, path, credentials, query or fragment. Credentialed HTTP CORS, mutation Origin validation and Socket.IO must agree. Do not widen to wildcard origins to make previews work. Forward WebSocket upgrades and retain the trusted single-proxy topology (`trust proxy = 1`). |
| Cookies | Production access cookie is HttpOnly, Secure, SameSite=None, Path=/; frontend uses credentials. Test real browser cross-site-cookie acceptance. Same-site custom domains can avoid third-party-cookie restrictions. Cookie-authenticated sockets require the approved Origin; origin-less explicit-token clients remain supported. |
| Google OAuth | Configure all three backend variables: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI=https://<backend-host>/api/auth/google/callback`. Register that exact redirect URI in Google Cloud, the canonical frontend origin, and appropriate consent-screen/test-user access. OAuth state remains HttpOnly/Secure/SameSite=Lax. No JWT is returned to frontend JavaScript. |

### Controlled cutover requirement

Render normally overlaps old/new instances during a zero-downtime deploy. Realtime Yjs identities and rooms are process-local; running two writable instances against one database is not supported. Use a paid Render maintenance window or an independently verified traffic gate before deployment/rollback. Keep public HTTP and WebSocket traffic blocked until the old process has terminated and only the new process is serving. Ask connected users to wait for Saved and export recovery drafts before the window. Render maintenance mode must not be assumed to close existing WebSockets immediately: verify the old process has stopped before reopening traffic. Do not run an uncoordinated rolling deployment or scale-out. If the hosting plan cannot enforce this, deployment remains blocked.

## Operator commands: approval required, not executed

The following commands are PowerShell. Run in a clean checkout of the final RC commit. Populate nonsecret identifiers below and obtain credentials through the OS/CI secret manager, without printing them, placing them in command arguments, or storing them in Git. Disable shell transcription/debug output. Render/Vercel auto-deploys must be disabled for this release before an approved push. `RENDER_API_KEY` and PostgreSQL password files remain external to this repository. Vercel CLI must already be authenticated and linked to the intended production project/team.

Required operator variables: `RENDER_SERVICE_ID`, `RENDER_API_KEY`, `PREVIOUS_RENDER_DEPLOY_ID`, `PREVIOUS_VERCEL_DEPLOYMENT_URL`, `VERCEL_SCOPE`, `BACKEND_ORIGIN`, `FRONTEND_ORIGIN`, `PGSERVICEFILE`, `PGPASSFILE`, `EXPECTED_PROD_DATABASE`, `EXPECTED_PROD_ROLE`, `BACKUP_DIRECTORY`. Actual service IDs and domains were not supplied, so no account-specific values are guessed.

### 1. Capture the exact candidate and prepare backup

Configure a libpq service named `god_notes_production_direct` in the external `PGSERVICEFILE` with the direct Neon host, database, user, verified TLS settings and no password. Supply the password only via permission-restricted `PGPASSFILE`. Use PostgreSQL client tools compatible with the server version. Store dumps in an access-controlled encrypted location outside the repository.

```powershell
$ErrorActionPreference = 'Stop'
$rcCommit = (git rev-parse HEAD).Trim()
if ((git branch --show-current).Trim() -ne 'release/lifecycle-brevo-rc') { throw 'Wrong release branch' }
if (git status --porcelain) { throw 'Release checkout is not clean' }
git merge-base --is-ancestor lifecycle-release-v1 $rcCommit
if ($LASTEXITCODE -ne 0) { throw 'Lifecycle checkpoint missing' }
git merge-base --is-ancestor 523e65642b3d7a84638c84eba159b38c6cda51f2 $rcCommit
if ($LASTEXITCODE -ne 0) { throw 'Brevo implementation missing' }
$renderHeaders = @{ Authorization = "Bearer $env:RENDER_API_KEY" }
$renderService = "https://api.render.com/v1/services/$env:RENDER_SERVICE_ID"
Invoke-RestMethod -Method Patch -Uri $renderService -Headers $renderHeaders -ContentType 'application/json' -Body '{"autoDeploy":"no"}' | Out-Null
$env:PGSERVICE = 'god_notes_production_direct'
$expectedIdentity = "$env:EXPECTED_PROD_DATABASE|$env:EXPECTED_PROD_ROLE"
$identity = (psql -X --no-password --tuples-only --no-align --set=ON_ERROR_STOP=1 --command="SELECT current_database() || '|' || current_user").Trim()
if ($LASTEXITCODE -ne 0 -or $identity -ne $expectedIdentity) { throw 'Production backup target mismatch' }
psql -X --no-password --set=ON_ERROR_STOP=1 --command="SELECT table_name,column_name,is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('documents','workspaces','workspace_documents','google_accounts') ORDER BY table_name,ordinal_position"
if ($LASTEXITCODE -ne 0) { throw 'Schema inspection failed' }
# Operator: compare this metadata with migrations 001-014; stop if incompatible.
$backup = Join-Path $env:BACKUP_DIRECTORY ("god-notes-before-$($rcCommit.Substring(0,12))-" + (Get-Date -Format 'yyyyMMddTHHmmss') + '.dump')
pg_dump --no-password --format=custom --no-owner --no-acl --file=$backup
if ($LASTEXITCODE -ne 0) { throw 'Backup failed; do not deploy' }
pg_restore --list $backup | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Backup archive validation failed' }
Get-FileHash -Algorithm SHA256 -LiteralPath $backup
Remove-Item Env:PGSERVICE
```

This is a consistent database snapshot, not a guarantee of recoverability without a restore rehearsal. Before deployment, rehearse restoration into an empty disposable Neon recovery branch/database, with a separately reviewed libpq service `god_notes_recovery_empty`:

```powershell
$env:PGSERVICE = 'god_notes_recovery_empty'
$existingTables = psql -X --no-password --tuples-only --no-align --set=ON_ERROR_STOP=1 --command="SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'"
if ($LASTEXITCODE -ne 0 -or [int]$existingTables -ne 0) { throw 'Recovery target must be empty; never restore over production' }
pg_restore --no-password --exit-on-error --single-transaction --no-owner --no-acl --dbname='service=god_notes_recovery_empty' $backup
if ($LASTEXITCODE -ne 0) { throw 'Restore rehearsal failed' }
Remove-Item Env:PGSERVICE
```

Do not restore over the live production database as part of ordinary code rollback. A data recovery decision needs separate authorization and reconciliation of writes after the backup.

### 2. Approved publication and deployment

First enable the verified maintenance/traffic gate described above. Record the currently live Render deploy ID, Vercel deployment URL and environment configuration for rollback. Disable Vercel Git auto-deploys for the release branch before the approved push. The release SHA must be available in Render's linked remote repository before calling its deploy endpoint.

```powershell
# These mutate remote systems: execute only after explicit release approval.
git push origin HEAD:refs/heads/release/lifecycle-brevo-rc
if ($LASTEXITCODE -ne 0) { throw 'Approved release push failed' }
$deployBody = @{ commitId = $rcCommit; clearCache = 'do_not_clear' } | ConvertTo-Json
$renderDeploy = Invoke-RestMethod -Method Post -Uri "$renderService/deploys" -Headers $renderHeaders -ContentType 'application/json' -Body $deployBody
$renderDeployId = $renderDeploy.id
if (!$renderDeployId) { throw 'Render returned no deployment ID' }
do {
    Start-Sleep -Seconds 5
    $status = Invoke-RestMethod -Uri "$renderService/deploys/$renderDeployId" -Headers $renderHeaders
    if ($status.status -in @('build_failed','update_failed','pre_deploy_failed','canceled','deactivated')) { throw "Render deploy failed: $($status.status)" }
} until ($status.status -eq 'live')

Push-Location frontend
try {
    vercel pull --yes --environment=production --scope $env:VERCEL_SCOPE
    if ($LASTEXITCODE -ne 0) { throw 'Vercel production configuration pull failed' }
    vercel build --prod --scope $env:VERCEL_SCOPE
    if ($LASTEXITCODE -ne 0) { throw 'Vercel production build failed' }
    $candidateUrl = (vercel deploy --prebuilt --prod --skip-domain --yes --scope $env:VERCEL_SCOPE).Trim()
    if ($LASTEXITCODE -ne 0 -or $candidateUrl -notmatch '^https://') { throw 'Vercel candidate deployment failed' }
    vercel promote $candidateUrl --yes --scope $env:VERCEL_SCOPE
    if ($LASTEXITCODE -ne 0) { throw 'Vercel promotion failed' }
} finally { Pop-Location }
```

The unique staged Vercel URL is intentionally not authorized for backend cookies; authenticate only from the canonical `FRONTEND_ORIGIN` after promotion. Confirm the old Render process and sockets have terminated, retain only one new process, then reopen the maintenance gate. Never commit downloaded `.vercel` configuration or environment files.

### 3. Smoke tests after approved deployment

```powershell
$health = Invoke-RestMethod -Uri "$env:BACKEND_ORIGIN/api/health"
if ($health.status -ne 'ok') { throw 'Backend health failed' }
$cors = Invoke-WebRequest -Uri "$env:BACKEND_ORIGIN/api/health" -Headers @{ Origin = $env:FRONTEND_ORIGIN }
if ($cors.Headers['Access-Control-Allow-Origin'] -ne $env:FRONTEND_ORIGIN -or $cors.Headers['Access-Control-Allow-Credentials'] -ne 'true') { throw 'Credentialed CORS mismatch' }
foreach ($route in @('/documents','/workspaces','/trash')) {
    $page = Invoke-WebRequest -Uri "$env:FRONTEND_ORIGIN$route"
    if ($page.StatusCode -ne 200 -or $page.Content -notmatch '<div id="root">') { throw "SPA route failed: $route" }
}
$handshake = Invoke-WebRequest -Uri "$env:BACKEND_ORIGIN/socket.io/?EIO=4&transport=polling" -Headers @{ Origin = $env:FRONTEND_ORIGIN }
if ($handshake.Content -notmatch '^0\{') { throw 'Engine.IO handshake failed' }
```

The handshake verifies transport reachability, not authenticated collaboration. In two isolated browser profiles, sign in through Google from the canonical origin and verify `/api/users/me`, an HttpOnly/Secure access cookie, no JWT response body, actual WebSocket upgrade and no Origin/CORS errors. Using only approved dedicated smoke accounts/documents, verify rich-text edit/Saved/reload, shared editing/presence/selection, reconnect/recovery and revocation; exercise document/workspace trash restoration and explicit orphan adoption. Export unsaved drafts before closing tabs. Check both OTP and password-reset mail arrive in the designated smoke mailbox, tokens/links work, and no OTP/token/API key appears in server logs. Provider acceptance alone is insufficient. Remove only smoke fixtures you created. Never point `test:lifecycle` or `test:e2e` at production; they require the dedicated local database.

### 4. Approved rollback

Keep maintenance enabled or re-enable it and drain/terminate the outgoing process before admitting clients to a rolled-back process. Confirm that the previous backend/frontend can read current lifecycle states and rich-text snapshot representation; otherwise stop and prepare a forward fix. Revert relevant environment configuration separately: provider rollback to Resend needs its previous valid configuration, and Render/Vercel artifact rollback must not be assumed to roll back all environment settings.

```powershell
# Reuse the recorded IDs, not an inferred previous Git SHA or the merge base.
$rollbackBody = @{ deployId = $env:PREVIOUS_RENDER_DEPLOY_ID } | ConvertTo-Json
$rollback = Invoke-RestMethod -Method Post -Uri "$renderService/rollback" -Headers $renderHeaders -ContentType 'application/json' -Body $rollbackBody
if (!$rollback.id) { throw 'Render returned no rollback deployment ID' }
do {
    Start-Sleep -Seconds 5
    $rolled = Invoke-RestMethod -Uri "$renderService/deploys/$($rollback.id)" -Headers $renderHeaders
    if ($rolled.status -in @('build_failed','update_failed','pre_deploy_failed','canceled','deactivated')) { throw 'Render rollback failed; keep maintenance enabled' }
} until ($rolled.status -eq 'live')
Push-Location frontend
try {
    vercel rollback $env:PREVIOUS_VERCEL_DEPLOYMENT_URL --scope $env:VERCEL_SCOPE
    if ($LASTEXITCODE -ne 0) { throw 'Vercel rollback failed' }
} finally { Pop-Location }
# Recheck process isolation, environment, and the smoke tests before reopening traffic.
```

Keep auto-deploys disabled until the release/rollback decision is settled. Database restore and provider credential rotation are not automatic rollback steps.

## Sources checked

- [Brevo transactional email](https://developers.brevo.com/docs/send-a-transactional-email), [verified senders/domains](https://developers.brevo.com/docs/getting-started-with-senders-and-domains).
- [Neon direct connections and pooling limits](https://neon.com/docs/connect/connection-pooling).
- [Render deployment lifecycle](https://render.com/docs/deploys), [maintenance mode](https://render.com/docs/maintenance-mode), [trigger deploy API](https://api-docs.render.com/reference/create-deploy), [rollback API](https://api-docs.render.com/reference/rollback-deploy), [Node runtime](https://render.com/docs/node-version).
- [Vercel staged production deployment](https://vercel.com/docs/cli/deploy), [promotion](https://vercel.com/docs/cli/promote), [rollback](https://vercel.com/docs/cli/rollback).
- [Google OAuth web server redirect requirements](https://developers.google.com/identity/protocols/oauth2/web-server).
- [ws advisory](https://github.com/advisories/GHSA-37g9-w4hg-h9qr), [proxy-addr advisory](https://github.com/advisories/GHSA-jqcg-44mw-7w3h), [React Router advisory](https://github.com/advisories/GHSA-2rq8-3rm6-2w8f).
