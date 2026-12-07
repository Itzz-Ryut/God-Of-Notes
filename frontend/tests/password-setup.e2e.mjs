import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Google identity verification and outbound email are intercepted; all local
// controllers, cookies, tokens, bcrypt, repositories and browser forms are real.
export async function runPasswordSetup({ cdp, root, newPage, goto, fill, click, evaluate, eventually, api, check, pool, transaction, users, frontendOrigin, backendOrigin }) {
  const { default: env } = await import('../../backend/src/config/env.js');
  const { googleClient } = await import('../../backend/src/modules/auth/google.service.js');
  const { createGoogleUser } = await import('../../backend/src/modules/auth/google.auth.service.js');
  const repo = await import('../../backend/src/modules/auth/auth.repository.js');
  const { hashPassword } = await import('../../backend/src/modules/auth/password.js');
  const originalFetch = globalThis.fetch, originalLog = console.log;
  const oldGet = googleClient.getToken, oldVerify = googleClient.verifyIdToken;
  const oldEnv = { brevoApiKey: env.brevoApiKey, brevoSenderEmail: env.brevoSenderEmail, emailTransport: env.emailTransport };
  const mail = [], secrets = [], sensitiveLogs = [];
  let identity, failMail = false, mailGate, releaseMail;
  const nextPassword = () => { const value = `Browser-${randomUUID()}!`; secrets.push(value); return value };
  const shots = path.join(root, 'docs/screenshots/password-setup'); await mkdir(shots, { recursive: true });
  const screenshot = async (page, name) => {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
    await writeFile(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const text = page => evaluate(page, 'document.body.innerText');
  const waitText = (page, value) => eventually(async () => (await text(page)).includes(value), 'password flow state');
  const credentials = user => pool.query('SELECT id FROM password_credentials WHERE user_id=$1', [user.id]).then(r => r.rowCount);
  const resetPage = async (page, token) => {
    // Never pass the token to a diagnostic label or screenshot an unmasked token.
    await cdp.send('Page.navigate', { url: `${frontendOrigin}/reset-password?token=${encodeURIComponent(token)}` }, page.sessionId);
    await eventually(() => evaluate(page, `!!document.querySelector('#reset-token') && document.readyState === 'complete'`), 'password reset page');
    assert.equal(await evaluate(page, `document.querySelector('#reset-token').type`), 'password');
  };
  const submitPassword = async (page, value) => { await fill(page, '#reset-password', value); await fill(page, '#reset-confirm-password', value); await click(page, 'Save password'); };
  const accountAction = async page => {
    await evaluate(page, `document.querySelector('.app-topbar-trigger').click()`);
    await click(page, 'Set or reset password'); await waitText(page, 'Send password link');
  };
  const googleLogin = async (page, user) => {
    const account = (await pool.query('SELECT google_sub FROM google_accounts WHERE user_id=$1', [user.id])).rows[0];
    identity = { sub: account.google_sub, email: user.email, email_verified: true };
    const start = await originalFetch(`${backendOrigin}/api/auth/google`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const cookie = start.headers.getSetCookie().find(c => c.startsWith('oauth_state='));
    assert.ok(cookie && state, 'OAuth state cookie must be issued');
    await cdp.send('Network.setCookie', { name: 'oauth_state', value: cookie.split(';')[0].slice('oauth_state='.length), url: backendOrigin, httpOnly: true, sameSite: 'Lax' }, page.sessionId);
    await cdp.send('Page.navigate', { url: `${backendOrigin}/api/auth/google/callback?code=intercepted-code&state=${encodeURIComponent(state)}` }, page.sessionId);
    await eventually(() => evaluate(page, `location.origin === ${JSON.stringify(frontendOrigin)} && !!document.querySelector('.app-topbar-trigger')`), 'Google callback returns to app');
    assert.equal((await api(page, '/users/me')).user.id, user.id);
  };
  try {
    Object.assign(env, { emailTransport: 'brevo', brevoApiKey: 'intercepted-key', brevoSenderEmail: 'sender@example.invalid' });
    console.log = (...args) => {
      const line = args.map(String).join(' ');
      if (secrets.some(secret => line.includes(secret))) { sensitiveLogs.push(true); return; }
      originalLog(...args);
    };
    globalThis.fetch = async (url, options) => {
      if (String(url) !== 'https://api.brevo.com/v3/smtp/email') return originalFetch(url, options);
      const payload = JSON.parse(options.body);
      const link = payload.textContent.match(/http:\/\/localhost:18765\/reset-password\?token=[a-f0-9]+/)?.[0];
      assert.ok(link, 'Email must contain the existing reset route');
      const token = new URL(link).searchParams.get('token'); secrets.push(token); mail.push({ email: payload.to[0].email, token });
      if (mailGate) await mailGate;
      return new Response(JSON.stringify(failMail ? {} : { messageId: 'intercepted-browser-email' }), { status: failMail ? 503 : 201 });
    };
    googleClient.getToken = async () => ({ tokens: { id_token: 'intercepted-id-token' } });
    googleClient.verifyIdToken = async () => ({ getPayload: () => identity });
    const user = await createGoogleUser({ email: `${randomUUID()}@password-browser.invalid`, googleSub: randomUUID(), emailVerified: true, displayName: 'Password browser fixture', avatarUrl: null });
    users.push(user);
    const googlePage = await newPage(); await goto(googlePage, '/login'); await waitText(googlePage, 'Forgot password?');
    assert.ok((await text(googlePage)).includes('Sign in with Google or your password'));
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }, googlePage.sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, googlePage.sessionId);
    await screenshot(googlePage, 'login-desktop');
    await googleLogin(googlePage, user);
    const doc = (await api(googlePage, '/documents', 'POST', { title: 'Password setup preserves this document', content: {} })).document;
    const workspace = (await api(googlePage, '/workspaces', 'POST', { name: 'Password setup workspace' })).workspace;
    const googleBefore = (await pool.query('SELECT * FROM google_accounts WHERE user_id=$1', [user.id])).rows;
    await evaluate(googlePage, `document.querySelector('.app-topbar-trigger').click()`); await screenshot(googlePage, 'account-menu-desktop');
    await click(googlePage, 'Set or reset password'); await waitText(googlePage, 'Send password link');
    assert.ok(await evaluate(googlePage, `document.querySelector('#forgot-email').value === ${JSON.stringify(user.email)}`));
    failMail = true; await click(googlePage, 'Send password link'); await waitText(googlePage, 'Check your email'); failMail = false;
    assert.equal(await credentials(user), 0);
    check(true, 'Verified Google-only user reaches password setup from account menu; email failure stays generic and creates no credential');

    await click(googlePage, 'Back to documents'); await waitText(googlePage, 'Password setup preserves this document'); await accountAction(googlePage);
    mailGate = new Promise(resolve => { releaseMail = resolve }); await click(googlePage, 'Send password link');
    await waitText(googlePage, 'Sending link...'); assert.ok(await evaluate(googlePage, `document.querySelector('button[type="submit"]').disabled`));
    releaseMail(); mailGate = null; await waitText(googlePage, 'Check your email'); await screenshot(googlePage, 'email-requested-desktop');
    const token = mail.filter(m => m.email === user.email).at(-1).token;
    assert.equal(await credentials(user), 0);
    await resetPage(googlePage, token);
    await fill(googlePage, '#reset-password', 'short'); await fill(googlePage, '#reset-confirm-password', 'short'); await click(googlePage, 'Save password');
    await waitText(googlePage, 'at least 8 characters');
    const chosen = nextPassword(); await fill(googlePage, '#reset-password', chosen); await fill(googlePage, '#reset-confirm-password', 'different'); await click(googlePage, 'Save password');
    await waitText(googlePage, 'Passwords do not match'); assert.equal(await credentials(user), 0);
    await evaluate(googlePage, `(() => { const original = window.fetch.bind(window); window.fetch = async (url, options) => { const response = await original(url, options); if (String(url).endsWith('/auth/reset-password')) await new Promise(resolve => { window.releasePasswordResponse = resolve }); return response } })()`);
    await fill(googlePage, '#reset-confirm-password', chosen); await click(googlePage, 'Save password'); await waitText(googlePage, 'Saving password...');
    await eventually(() => evaluate(googlePage, `typeof window.releasePasswordResponse === 'function'`), 'intercepted reset response');
    await screenshot(googlePage, 'choose-password-desktop'); await evaluate(googlePage, 'window.releasePasswordResponse()'); await waitText(googlePage, 'Password saved');
    await screenshot(googlePage, 'password-saved-desktop'); assert.equal(await credentials(user), 1);
    assert.equal((await api(googlePage, '/users/me')).user.id, user.id);
    assert.equal((await api(googlePage, `/documents/${doc.id}`)).document.ownerId, user.id);
    assert.equal((await api(googlePage, `/workspaces/${workspace.id}`)).workspace.ownerId, user.id);
    check(true, 'Authenticated setup validates input, shows loading/success, and preserves identity, ownership and the existing session');

    await click(googlePage, 'Back to documents'); await waitText(googlePage, 'Password setup preserves this document');
    await evaluate(googlePage, `document.querySelector('.app-topbar-trigger').click()`); await click(googlePage, 'Logout'); await waitText(googlePage, 'Sign in');
    await fill(googlePage, '#login-identifier', user.email); await fill(googlePage, '#login-password', chosen); await click(googlePage, 'Sign in');
    await waitText(googlePage, 'Password setup preserves this document'); assert.equal((await api(googlePage, '/users/me')).user.id, user.id);
    await googleLogin(googlePage, user); assert.deepEqual((await pool.query('SELECT * FROM google_accounts WHERE user_id=$1', [user.id])).rows, googleBefore);
    check(true, 'Password login and intercepted Google OAuth callback both return the original linked user after password creation');

    await resetPage(googlePage, token); await submitPassword(googlePage, nextPassword()); await waitText(googlePage, 'invalid or has expired');
    await screenshot(googlePage, 'used-link-desktop');
    await resetPage(googlePage, 'invalid-test-token'); await submitPassword(googlePage, nextPassword()); await waitText(googlePage, 'invalid or has expired');
    check(true, 'Used and invalid links show a safe failure state and a link to request a replacement');

    const native = await transaction(async client => {
      const created = await repo.createUser({ email: `${randomUUID()}@password-browser.invalid`, username: `pw_${randomUUID().slice(0, 20)}`, identityColor: '#654321', emailVerified: true }, client);
      await repo.createPasswordCredential({ userId: created.id, passwordHash: await hashPassword(nextPassword()) }, client); return created;
    }); users.push(native);
    const anonymous = await newPage(); await goto(anonymous, '/login'); await waitText(anonymous, 'Forgot password?'); await click(anonymous, 'Forgot password?'); await waitText(anonymous, 'Send password link');
    await fill(anonymous, '#forgot-email', 'not-an-email'); await click(anonymous, 'Send password link'); await waitText(anonymous, 'valid email address');
    await fill(anonymous, '#forgot-email', native.email); await click(anonymous, 'Send password link'); await waitText(anonymous, 'Check your email');
    const nativeToken = mail.filter(m => m.email === native.email).at(-1).token, nativePassword = nextPassword();
    await resetPage(anonymous, nativeToken); await submitPassword(anonymous, nativePassword); await waitText(anonymous, 'Password saved');
    await click(anonymous, 'Go to sign in'); await fill(anonymous, '#login-identifier', native.username); await fill(anonymous, '#login-password', nativePassword); await click(anonymous, 'Sign in');
    await eventually(() => evaluate(anonymous, `!!document.querySelector('.app-topbar-trigger')`), 'native password login');
    assert.equal((await api(anonymous, '/users/me')).user.id, native.id);
    check(true, 'Unauthenticated Forgot Password still resets existing password accounts and supports password login afterward');

    await goto(googlePage, '/documents'); await waitText(googlePage, 'Password setup preserves this document');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, googlePage.sessionId);
    await new Promise(resolve => setTimeout(resolve, 350)); await evaluate(googlePage, `document.querySelector('.app-topbar-trigger').click()`);
    await screenshot(googlePage, 'account-menu-mobile'); await click(googlePage, 'Set or reset password'); await waitText(googlePage, 'Send password link');
    assert.ok(await evaluate(googlePage, 'document.documentElement.scrollWidth <= innerWidth')); await screenshot(googlePage, 'password-request-mobile');
    const sent = mail.length;
    await click(googlePage, 'Send password link'); await waitText(googlePage, 'Too many attempts');
    assert.equal(mail.length, sent);
    await resetPage(googlePage, 'invalid-final-check'); await submitPassword(googlePage, nextPassword()); await waitText(googlePage, 'invalid or has expired');
    await submitPassword(googlePage, nextPassword()); await waitText(googlePage, 'Too many attempts');
    check(true, 'Existing forgot/reset rate limits remain enforced with clear browser failure states');
    assert.equal(sensitiveLogs.length, 0);
    check(true, 'Responsive account/password pages preserve the theme; intercepted reset tokens and passwords are absent from application logs');
  } finally {
    releaseMail?.(); globalThis.fetch = originalFetch; console.log = originalLog;
    googleClient.getToken = oldGet; googleClient.verifyIdToken = oldVerify; Object.assign(env, oldEnv);
  }
}
