import 'dotenv/config';
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { assertLifecycleTestTarget, verifyLifecycleTestIdentity } from '../src/database/lifecycleTestSafety.js';

assertLifecycleTestTarget(process.env.DATABASE_URL);
process.env.NODE_ENV = 'test'; process.env.EMAIL_TRANSPORT = 'brevo';
process.env.FRONTEND_URL = 'http://localhost:18765';
process.env.BREVO_API_KEY = 'intercepted-test-key'; process.env.BREVO_SENDER_EMAIL = 'sender@example.invalid';
process.env.GOOGLE_CLIENT_ID = 'intercepted-client'; process.env.GOOGLE_CLIENT_SECRET = 'intercepted-secret';
process.env.GOOGLE_REDIRECT_URI = 'http://localhost:18766/api/auth/google/callback';
const { default: pool } = await import('../src/database/pool.js');
let faultUserId;
const connect = pool.connect.bind(pool);
pool.connect = callback => {
  const checked = connect().then(async client => {
    try { await verifyLifecycleTestIdentity(client); }
    catch (error) { client.release(); throw error; }
    return new Proxy(client, { get(target, property) {
      if (property === 'query') return (...args) => {
        if (faultUserId && typeof args[0] === 'string' && args[0].includes('INSERT INTO password_credentials') && args[1]?.[0] === faultUserId) {
          faultUserId = null; return Promise.reject(new Error('Injected credential persistence failure'));
        }
        return target.query(...args);
      };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  });
  if (!callback) return checked;
  checked.then(client => callback(null, client, client.release), callback);
};
const { default: transaction } = await import('../src/database/transaction.js');
const auth = await import('../src/modules/auth/auth.service.js');
const repo = await import('../src/modules/auth/auth.repository.js');
const google = await import('../src/modules/auth/google.auth.service.js');
const { googleClient } = await import('../src/modules/auth/google.service.js');
const { hashPassword, verifyPassword } = await import('../src/modules/auth/password.js');
const { hashResetToken } = await import('../src/modules/auth/passwordReset.js');
const docs = await import('../src/modules/documents/documents.service.js');
const workspaces = await import('../src/modules/workspaces/workspaces.service.js');
const authorization = await import('../src/modules/authorization/authorization.service.js');
const { default: authenticate } = await import('../src/middleware/authenticate.js');
const userIds = [], documentIds = [], workspaceIds = [], secrets = [], mail = [], logs = [];
const originalFetch = globalThis.fetch, originalLog = console.log;
let failMail = false, googleIdentity;
const generic = 'If an account exists for this email, a password reset link has been sent';
const password = () => { const value = `Fixture-${randomUUID()}!`; secrets.push(value); return value };
const credentialCount = async user => Number((await pool.query('SELECT count(*) AS n FROM password_credentials WHERE user_id=$1', [user.id])).rows[0].n);
const tokenRow = token => repo.findPasswordResetByTokenHash(hashResetToken(token));
const invalid = promise => assert.rejects(promise, error => error.statusCode === 400 && error.message === 'Invalid or expired password reset token');
async function fixture({ googleOnly = true, verified = true, credential = false } = {}) {
  const email = `${randomUUID()}@password-setup.invalid`;
  let user;
  if (googleOnly && verified) {
    user = await google.createGoogleUser({ email, googleSub: randomUUID(), emailVerified: true, displayName: 'Password setup fixture', avatarUrl: null });
  } else {
    user = await transaction(client => repo.createUser({ email, username: `pw_${randomUUID().slice(0, 20)}`, identityColor: '#123456', emailVerified: verified }, client));
  }
  userIds.push(user.id);
  if (credential) await transaction(async client => repo.createPasswordCredential({ userId: user.id, passwordHash: await hashPassword(password()) }, client));
  return user;
}
async function issue(user) {
  assert.equal((await auth.forgotPassword({ email: `  ${user.email.toUpperCase()}  ` })).message, generic);
  const letter = mail.filter(m => m.email === user.email).at(-1);
  assert.ok(letter, 'Reset email must be intercepted');
  return letter.token;
}

before(() => {
  console.log = (...args) => { logs.push(args.map(String).join(' ')); };
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://api.brevo.com/v3/smtp/email', 'External network access is forbidden');
    const payload = JSON.parse(options.body);
    const link = payload.textContent.match(/http:\/\/localhost:18765\/reset-password\?token=[a-f0-9]+/)?.[0];
    if (link) {
      const token = new URL(link).searchParams.get('token'); secrets.push(token);
      mail.push({ email: payload.to[0].email, token });
    } else {
      const otp = payload.textContent.match(/\b\d{6}\b/)?.[0];
      assert.ok(otp, 'Expected verification OTP in intercepted email'); secrets.push(otp);
      mail.push({ email: payload.to[0].email, otp });
    }
    return new Response(JSON.stringify(failMail ? {} : { messageId: 'intercepted' }), { status: failMail ? 503 : 201 });
  };
  googleClient.getToken = async () => ({ tokens: { id_token: 'intercepted-id-token' } });
  googleClient.verifyIdToken = async () => ({ getPayload: () => googleIdentity });
});
after(async () => {
  console.log = originalLog; globalThis.fetch = originalFetch;
  try {
    await transaction(async client => {
      await client.query('DELETE FROM workspaces WHERE id=ANY($1::uuid[])', [workspaceIds]);
      await client.query('DELETE FROM documents WHERE id=ANY($1::uuid[])', [documentIds]);
      await client.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [userIds]);
    });
    for (const [table, ids] of [['users', userIds], ['documents', documentIds], ['workspaces', workspaceIds]]) {
      assert.equal((await pool.query(`SELECT id FROM ${table} WHERE id=ANY($1::uuid[])`, [ids])).rowCount, 0);
    }
    assert.ok(secrets.every(secret => !logs.some(line => line.includes(secret))), 'Passwords and raw tokens must never appear in application logs');
    originalLog('Password setup: dedicated database identity verified; only tracked fixtures removed; intercepted mail only; no raw tokens/passwords logged.');
  } finally { await pool.end(); }
});

test('Google-only setup preserves identity, Google linkage, documents, workspace ownership and grants; both logins work', async () => {
  const user = await fixture(), member = await fixture({ googleOnly: false });
  const { document } = await docs.createDocumentForUser(user, { title: 'Password identity fixture', content: {} }); documentIds.push(document.id);
  const { workspace } = await workspaces.createWorkspaceForUser(user, { name: 'Password identity workspace' }); workspaceIds.push(workspace.id);
  await authorization.grantDocumentPermission(user.id, document.id, member.id, 'VIEWER');
  await workspaces.addWorkspaceMemberForUser(user, workspace.id, { userId: member.id, role: 'EDITOR' });
  const snapshot = async () => ({
    user: (await pool.query('SELECT * FROM users WHERE id=$1', [user.id])).rows,
    google: (await pool.query('SELECT * FROM google_accounts WHERE user_id=$1', [user.id])).rows,
    document: (await pool.query('SELECT * FROM documents WHERE id=$1', [document.id])).rows,
    workspace: (await pool.query('SELECT * FROM workspaces WHERE id=$1', [workspace.id])).rows,
    permission: (await pool.query('SELECT * FROM document_permissions WHERE document_id=$1', [document.id])).rows,
    memberships: (await pool.query('SELECT * FROM workspace_members WHERE workspace_id=$1 ORDER BY user_id', [workspace.id])).rows,
  });
  const before = await snapshot(), account = before.google[0];
  googleIdentity = { sub: account.google_sub, email: user.email, email_verified: true };
  const oldGoogleSession = await google.handleGoogleCallback('intercepted-code');
  const token = await issue(user); assert.equal(await credentialCount(user), 0);
  const next = password(); await auth.resetPassword({ token, password: next });
  assert.equal(await credentialCount(user), 1);
  assert.deepEqual(await snapshot(), before);
  assert.equal((await auth.login({ identifier: user.email, password: next })).user.id, user.id);
  assert.equal((await google.handleGoogleCallback('intercepted-code')).user.id, user.id);
  const req = { headers: { authorization: `Bearer ${oldGoogleSession.accessToken}` } };
  await new Promise((resolve, reject) => authenticate(req, {}, error => error ? reject(error) : resolve()));
  assert.equal(req.user.id, user.id, 'Existing JWT sessions retain their prior validity');
  const credential = await repo.findPasswordCredentialByUserId(user.id);
  assert.match(credential.password_hash, /^\$2[aby]\$12\$/);
});

test('registration, verification, login and verification expiry use the existing real auth services', async () => {
  const email = `${randomUUID()}@password-setup.invalid`, chosen = password();
  const registered = await auth.register({ username: `reg_${randomUUID().slice(0,16)}`, email, password: chosen });
  userIds.push(registered.user.id);
  assert.equal(registered.user.emailVerified, false);
  assert.ok(!('password_hash' in registered.user) && !('accessToken' in registered), 'Registration returns only public data');
  await assert.rejects(auth.login({ identifier: email, password: chosen }), e => e.statusCode === 403);
  const otp = mail.filter(m => m.email === email).at(-1).otp;
  await assert.rejects(auth.verifyEmail({ email, otp: otp === '000000' ? '111111' : '000000' }), e => e.statusCode === 400);
  await auth.verifyEmail({ email, otp });
  assert.equal((await auth.login({ identifier: email, password: chosen })).user.id, registered.user.id);
  await assert.rejects(auth.verifyEmail({ email, otp }), e => e.statusCode === 409);
  const secondEmail = `${randomUUID()}@password-setup.invalid`;
  const second = await auth.register({ username: `reg_${randomUUID().slice(0,16)}`, email: secondEmail, password: password() }); userIds.push(second.user.id);
  const expiredOtp = mail.filter(m => m.email === secondEmail).at(-1).otp;
  await pool.query("UPDATE email_verifications SET expires_at=clock_timestamp()-interval '1 second' WHERE user_id=$1", [second.user.id]);
  await assert.rejects(auth.verifyEmail({ email: secondEmail, otp: expiredOtp }), e => e.statusCode === 400);
  assert.equal((await repo.findUserById(second.user.id)).email_verified, false);
});

test('email-verification expiry is enforced again after bcrypt and transaction lock waiting', async () => {
  const email = `${randomUUID()}@password-setup.invalid`;
  const registered = await auth.register({ username: `reg_${randomUUID().slice(0,16)}`, email, password: password() }); userIds.push(registered.user.id);
  const otp = mail.filter(m => m.email === email).at(-1).otp;
  let release, entered; const ready = new Promise(resolve => { entered = resolve }); const gate = new Promise(resolve => { release = resolve });
  const holding = transaction(async () => { entered(); await gate }); await ready;
  const verification = auth.verifyEmail({ email, otp }).then(() => true, () => false);
  try {
    await delay(600);
    await pool.query("UPDATE email_verifications SET expires_at=clock_timestamp()-interval '1 second' WHERE user_id=$1", [registered.user.id]);
  } finally { release(); await holding; }
  assert.equal(await verification, false, 'An OTP that expired while waiting must not be consumed');
  assert.equal((await repo.findUserById(registered.user.id)).email_verified, false);
});

test('existing password reset updates the same credential and replaces the old password', async () => {
  const user = await fixture({ googleOnly: false, credential: true }), before = await repo.findPasswordCredentialByUserId(user.id);
  const oldPassword = secrets.at(-1);
  const next = password(); await auth.resetPassword({ token: await issue(user), password: next });
  const after = await repo.findPasswordCredentialByUserId(user.id);
  assert.equal(after.id, before.id); assert.equal(await credentialCount(user), 1);
  assert.ok(after.password_hash !== before.password_hash); assert.ok(await verifyPassword(next, after.password_hash));
  await assert.rejects(auth.login({ identifier: user.email, password: oldPassword }), error => error.statusCode === 401);
});

test('invalid, expired and reused tokens never create or change credentials', async () => {
  const user = await fixture(); await invalid(auth.resetPassword({ token: randomUUID(), password: password() }));
  const expired = await issue(user);
  await pool.query("UPDATE password_resets SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash=$1", [hashResetToken(expired)]);
  await invalid(auth.resetPassword({ token: expired, password: password() })); assert.equal(await credentialCount(user), 0);
  const token = await issue(user); await auth.resetPassword({ token, password: password() });
  const hash = (await repo.findPasswordCredentialByUserId(user.id)).password_hash;
  await invalid(auth.resetPassword({ token, password: password() }));
  assert.equal((await repo.findPasswordCredentialByUserId(user.id)).password_hash, hash);
});

test('backend password validation rejects invalid lengths without consuming a valid token', async () => {
  const user = await fixture(), token = await issue(user);
  for (const value of ['short', 'x'.repeat(73)]) {
    await assert.rejects(auth.resetPassword({ token, password: value }), error => error.statusCode === 400 && error.code === 'INVALID_PASSWORD');
    assert.equal((await tokenRow(token)).used_at, null); assert.equal(await credentialCount(user), 0);
  }
  await auth.resetPassword({ token, password: password() }); assert.equal(await credentialCount(user), 1);
});

test('concurrent issuance leaves one usable token; superseded tokens are rejected', async () => {
  const user = await fixture(); await Promise.all([issue(user), issue(user), issue(user)]);
  const tokens = mail.filter(m => m.email === user.email).map(m => m.token);
  const rows = await Promise.all(tokens.map(tokenRow)); assert.equal(rows.filter(r => !r.used_at).length, 1);
  for (const token of tokens.filter((_, i) => rows[i].used_at)) await invalid(auth.resetPassword({ token, password: password() }));
  await auth.resetPassword({ token: tokens[rows.findIndex(r => !r.used_at)], password: password() }); assert.equal(await credentialCount(user), 1);
});

test('concurrent consumption has one winner and never creates duplicate credentials', async () => {
  const user = await fixture(), token = await issue(user);
  const results = await Promise.allSettled([password(), password()].map(value => auth.resetPassword({ token, password: value })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.statusCode, 400);
  assert.equal(await credentialCount(user), 1); assert.ok((await tokenRow(token)).used_at);
});

test('issuance racing with consumption supersedes the old token before a credential can be created', async () => {
  const user = await fixture(), old = await issue(user);
  const [issued, consumed] = await Promise.allSettled([issue(user), auth.resetPassword({ token: old, password: password() })]);
  assert.equal(issued.status, 'fulfilled'); assert.equal(consumed.status, 'rejected');
  assert.equal(consumed.reason.statusCode, 400); assert.equal(await credentialCount(user), 0);
  await auth.resetPassword({ token: issued.value, password: password() }); assert.equal(await credentialCount(user), 1);
});

test('successful consumption invalidates any additional outstanding legacy tokens', async () => {
  const user = await fixture(), token = await issue(user), legacy = randomUUID(); secrets.push(legacy);
  await transaction(client => repo.createPasswordReset({ userId: user.id, tokenHash: hashResetToken(legacy), expiresAt: new Date(Date.now() + 60000) }, client));
  await auth.resetPassword({ token, password: password() });
  assert.ok((await tokenRow(legacy)).used_at); await invalid(auth.resetPassword({ token: legacy, password: password() }));
});

test('expiry is revalidated after preliminary lookup and lock waiting', async () => {
  const user = await fixture(), token = await issue(user);
  let release, entered; const ready = new Promise(resolve => { entered = resolve }); const gate = new Promise(resolve => { release = resolve });
  const holding = transaction(async () => { entered(); await gate }); await ready;
  const rejected = invalid(auth.resetPassword({ token, password: password() }));
  try {
    await delay(600);
    await pool.query("UPDATE password_resets SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash=$1", [hashResetToken(token)]);
  } finally { release(); await holding; }
  await rejected; assert.equal(await credentialCount(user), 0); assert.equal((await tokenRow(token)).used_at, null);
});

test('credential persistence failure rolls back token consumption and permits a later valid attempt', async () => {
  const user = await fixture(), token = await issue(user); faultUserId = user.id;
  await assert.rejects(auth.resetPassword({ token, password: password() }), /Injected credential persistence failure/);
  assert.equal((await tokenRow(token)).used_at, null); assert.equal(await credentialCount(user), 0);
  await auth.resetPassword({ token, password: password() }); assert.equal(await credentialCount(user), 1);
});

test('unknown and unverified accounts have identical generic responses without email or credentials', async () => {
  const user = await fixture({ googleOnly: false, verified: false }), before = mail.length;
  assert.equal((await auth.forgotPassword({ email: `${randomUUID()}@unknown.invalid` })).message, generic);
  assert.equal((await auth.forgotPassword({ email: user.email })).message, generic);
  assert.equal(mail.length, before); assert.equal(await credentialCount(user), 0);
});

test('eligibility is checked again when a previously verified account consumes a token', async () => {
  const user = await fixture(), token = await issue(user);
  await pool.query('UPDATE users SET email_verified=false WHERE id=$1', [user.id]);
  await invalid(auth.resetPassword({ token, password: password() })); assert.equal(await credentialCount(user), 0);
});

test('email failure stays generic and creates no credential; subsequent issuance supersedes the failed delivery', async () => {
  const user = await fixture(); failMail = true;
  let failed;
  try { failed = await issue(user); } finally { failMail = false; }
  assert.equal(await credentialCount(user), 0);
  const next = await issue(user); await invalid(auth.resetPassword({ token: failed, password: password() }));
  await auth.resetPassword({ token: next, password: password() }); assert.equal(await credentialCount(user), 1);
});
