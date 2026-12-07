import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function runRegistrationAudit({ newPage, goto, fill, click, evaluate, eventually, api, check, users, pool }) {
  const { default: env } = await import('../../backend/src/config/env.js');
  const previous = { brevoApiKey: env.brevoApiKey, brevoSenderEmail: env.brevoSenderEmail, emailTransport: env.emailTransport };
  const originalFetch = globalThis.fetch;
  const email = `${randomUUID()}@registration-audit.invalid`, username = `audit_${randomUUID().slice(0,16)}`, password = `Audit-${randomUUID()}!`;
  let otp;
  const waitText = (page, text) => eventually(() => evaluate(page, `document.body.innerText.includes(${JSON.stringify(text)})`), 'registration audit state');
  try {
    Object.assign(env, { brevoApiKey: 'intercepted-audit-key', brevoSenderEmail: 'audit@example.invalid', emailTransport: 'brevo' });
    globalThis.fetch = async (url, options) => {
      if (String(url) !== 'https://api.brevo.com/v3/smtp/email') return originalFetch(url, options);
      const payload = JSON.parse(options.body); assert.equal(payload.to[0].email, email);
      otp = payload.textContent.match(/\b\d{6}\b/)?.[0]; assert.ok(otp, 'OTP must be intercepted, never printed');
      return new Response(JSON.stringify({ messageId: 'intercepted-audit' }), { status: 201 });
    };
    const page = await newPage(); await goto(page, '/register'); await waitText(page, 'Create account');
    await fill(page, '#register-username', username); await fill(page, '#register-email', email);
    await fill(page, '#register-password', password); await fill(page, '#register-confirm-password', password);
    await click(page, 'Create account'); await waitText(page, 'Account created');
    const row = (await pool.query('SELECT id FROM users WHERE email=$1', [email])).rows[0]; assert.ok(row); users.push(row);
    await click(page, 'Verify email now'); await waitText(page, 'Verify email');
    await fill(page, '#verify-otp', otp === '000000' ? '111111' : '000000'); await click(page, 'Verify email'); await waitText(page, 'invalid or expired');
    await click(page, 'Resend code'); await waitText(page, 'Too many attempts');
    await fill(page, '#verify-otp', otp); await click(page, 'Verify email'); await waitText(page, 'Email verified');
    await click(page, 'Go to sign in'); await fill(page, '#login-identifier', email); await fill(page, '#login-password', password); await click(page, 'Sign in');
    await eventually(() => evaluate(page, `!!document.querySelector('.app-topbar-trigger')`), 'verified login');
    const me = (await api(page, '/users/me')).user; assert.equal(me.id, row.id);
    assert.ok(!('password_hash' in me) && !('accessToken' in me) && !('token_hash' in me));
    assert.ok(await evaluate(page, `!document.cookie.includes('access_token')`));
    await evaluate(page, `document.querySelector('.app-topbar-trigger').click()`); await click(page, 'Logout'); await waitText(page, 'Sign in');
    await goto(page, '/documents'); await waitText(page, 'Sign in');
    check(true, 'Registration, wrong/correct OTP, resend cooldown, verified login and logout pass with intercepted OTP and public-only API data');
  } finally { globalThis.fetch = originalFetch; Object.assign(env, previous); }
}
