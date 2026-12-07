import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

async function harness(identity) {
  const source = await readFile(new URL('./google.auth.service.js', import.meta.url), 'utf8');
  const logs = [], calls = [];
  const context = vm.createContext({ console: { log: (...args) => logs.push(args) } });
  const mod = new vm.SourceTextModule(source, { context });
  await mod.link(async specifier => {
    const names = [...source.matchAll(/import\s+([\s\S]*?)\s+from\s+"([^"]+)"/g)].filter(m => m[2] === specifier)
      .flatMap(m => m[1].startsWith('{') ? m[1].slice(1,-1).split(',').map(s => s.trim()).filter(Boolean) : ['default']);
    const values = Object.fromEntries(names.map(name => [name, () => { calls.push(name); return null }]));
    if (specifier.endsWith('google.service.js')) values.getGoogleUser = async () => {
      if (identity) return identity;
      throw Object.assign(new Error('Provider request failed'), { config: { data: 'audit-sensitive-marker' }, response: { data: { id_token: 'audit-sensitive-marker' } } });
    };
    if (specifier.endsWith('AppError.js')) values.default = class extends Error { constructor(statusCode, code, message) { super(message); Object.assign(this, { statusCode, code }) } };
    if (specifier.endsWith('errorCodes.js')) values.default = { INVALID_GOOGLE_IDENTITY: 'INVALID_GOOGLE_IDENTITY', EMAIL_NOT_VERIFIED: 'EMAIL_NOT_VERIFIED' };
    return new vm.SyntheticModule(names, function () { for (const name of names) this.setExport(name, values[name]) }, { context });
  });
  await mod.evaluate();
  return { auth: mod.namespace, logs, calls };
}
test('Google provider failures never log provider objects or sensitive request/response material', async () => {
  const { auth, logs } = await harness();
  await assert.rejects(auth.handleGoogleCallback('audit-code'), error => error.statusCode === 401 && error.code === 'INVALID_GOOGLE_IDENTITY' && !error.message.includes('audit-sensitive-marker'));
  assert.ok(!JSON.stringify(logs).includes('audit-sensitive-marker'), 'Sensitive provider diagnostics must be excluded');
});
test('unverified Google identities are rejected before account lookup or creation', async () => {
  const { auth, calls } = await harness({ googleSub: 'audit-sub', email: 'audit@example.invalid', emailVerified: false });
  await assert.rejects(auth.handleGoogleCallback('audit-code'), error => error.statusCode === 403 && error.code === 'EMAIL_NOT_VERIFIED');
  assert.equal(calls.length, 0);
});
