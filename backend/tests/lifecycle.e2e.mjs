import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { assertLifecycleTestTarget, verifyLifecycleTestIdentity, assertNoPreexistingOrphans } from '../src/database/lifecycleTestSafety.js';

// Refuse any connection before importing the application's database pool.
assertLifecycleTestTarget(process.env.DATABASE_URL);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const artifactRoot = process.env.E2E_ARTIFACT_ROOT ? path.resolve(process.env.E2E_ARTIFACT_ROOT) : root;
const frontendOrigin = 'http://localhost:18765', backendOrigin = 'http://localhost:18766';
process.env.FRONTEND_URL = frontendOrigin;
process.env.NODE_ENV = 'test';
// No external mail or OAuth services are exercised by this local harness.
const passwordSetupCase = !process.env.E2E_CASES || process.env.E2E_CASES.split(',').includes('passwordsetup');
process.env.GOOGLE_CLIENT_ID = passwordSetupCase ? 'intercepted-client' : '';
process.env.GOOGLE_CLIENT_SECRET = passwordSetupCase ? 'intercepted-secret' : '';
process.env.GOOGLE_REDIRECT_URI = passwordSetupCase ? backendOrigin + '/api/auth/google/callback' : '';
process.env.BREVO_API_KEY = ''; process.env.BREVO_SENDER_EMAIL = '';
const { default: pool } = await import('../src/database/pool.js');
const originalConnect = pool.connect.bind(pool);
pool.connect = callback => {
  const verified = originalConnect().then(async client => {
    try { await verifyLifecycleTestIdentity(client); return client; }
    catch (error) { client.release(); throw error; }
  });
  if (!callback) return verified;
  verified.then(client => callback(null, client, client.release.bind(client)), callback);
};
await assertNoPreexistingOrphans(pool);
console.log('Verified dedicated localhost:5432 / god_of_notes_lifecycle_test / lifecycle_test_user; no pre-existing orphans.');
const { default: transaction } = await import('../src/database/transaction.js');
const { hashPassword } = await import('../src/modules/auth/password.js');
const { default: app } = await import('../src/app.js');
const realtime = await import('../src/modules/collaboration/realtime/realtime.handler.js');
const { persistCollaborationState } = await import('../src/modules/collaboration/collaboration.persistence.js');
const { setAccessTokenCookie } = await import('../src/modules/auth/auth.cookie.js');
const users = [], errors = [], checks = [];
let server, transport, vite, chrome, cdp, profile, gate, failedDocument, publicationFailure, fixtures = false;
const password = `Local-${randomUUID()}!`;
const selected = new Set((process.env.E2E_CASES ?? '').split(',').filter(Boolean));
const check = (condition, message) => { assert.ok(condition, message); checks.push(message); console.log(`PASS ${message}`); };

class CDP {
  constructor(ws) { this.ws = ws; this.next = 0; this.pending = new Map(); this.events = []; ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) { const request = this.pending.get(message.id); if (request) { clearTimeout(request.timer); this.pending.delete(message.id); message.error ? request.reject(new Error(JSON.stringify(message.error))) : request.resolve(message.result); } }
    else if (message.method === 'Page.javascriptDialogOpening' && message.params.type === 'beforeunload') { this.events.push(message); this.send('Page.handleJavaScriptDialog', {accept:true}, message.sessionId).catch(() => {}); }
    else if (['Runtime.exceptionThrown', 'Log.entryAdded'].includes(message.method)) this.events.push(message);
  }); ws.addEventListener('close', () => { for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error('Test browser closed')); } this.pending.clear(); }); }
  send(method, params = {}, sessionId) {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Test browser connection closed'));
    return new Promise((resolve, reject) => {
      const id = ++this.next, timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout ${method}`)); }, 15000);
      this.pending.set(id, { resolve, reject, timer }); this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}
async function eventually(fn, label, timeout = 14000) {
  const deadline = Date.now() + timeout; let last;
  while (Date.now() < deadline) { try { const result = await fn(); if (result) return result; } catch (error) { last = error; } await delay(100); }
  throw new Error(`Timeout: ${label}${last ? ': ' + last.message : ''}`);
}
async function evaluate(page, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, page.sessionId);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}
async function waitAction(page, text) { return eventually(() => evaluate(page, `[...document.querySelectorAll('button')].some(e => e.textContent.trim() === ${JSON.stringify(text)})`), `action ${text}`); }
const body = page => evaluate(page, 'document.body.innerText');
async function waitText(page, text) { return eventually(async () => (await body(page)).includes(text), text); }
async function goto(page, route) {
  await cdp.send('Page.navigate', { url: frontendOrigin + route }, page.sessionId);
  await eventually(() => evaluate(page, `(location.pathname === ${JSON.stringify(route.split('?')[0])} || location.pathname === '/login') && document.readyState === 'complete'`), `navigate ${route}`);
}
async function click(page, text, scope = 'document') {
  await eventually(() => evaluate(page, `(() => { const el = [...${scope}.querySelectorAll('button,a')].find(e => (e.textContent.trim() === ${JSON.stringify(text)} || e.getAttribute('aria-label') === ${JSON.stringify(text)}) && !e.disabled); if (!el) return false; const menu = el.closest('details'); if (menu) menu.open = true; el.click(); return true })()`), `click ${text}`);
}
async function fill(page, selector, value) {
  await eventually(() => evaluate(page, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el || el.disabled) return false; const setter = Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set; setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`), `fill ${selector}`);
}
async function confirm(page, action, confirmation = action) {
  await click(page, action);
  await eventually(() => evaluate(page, `!!document.querySelector('[role="alertdialog"]')`), 'confirmation dialog');
  await click(page, confirmation, `document.querySelector('[role="alertdialog"]')`);
  await eventually(() => evaluate(page, `!document.querySelector('[role="alertdialog"]')`), 'confirmation closes');
}
async function api(page, route, method = 'GET', data, expected) {
  const result = await evaluate(page, `(async () => { const response = await fetch(${JSON.stringify(backendOrigin + '/api' + route)}, { method: ${JSON.stringify(method)}, credentials: 'include', headers: {'Content-Type':'application/json'}, ${data === undefined ? '' : `body: JSON.stringify(${JSON.stringify(data)}),`} }); return {status: response.status, data: await response.json()} })()`);
  if (expected !== undefined) assert.equal(result.status, expected, `${method} ${route}: ${JSON.stringify(result.data)}`);
  else assert.ok(result.status >= 200 && result.status < 300, `${method} ${route}: ${JSON.stringify(result)}`);
  return result.data;
}
async function newPage() {
  const { browserContextId } = await cdp.send('Target.createBrowserContext');
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  for (const method of ['Page.enable', 'Runtime.enable', 'Network.enable', 'Log.enable']) await cdp.send(method, {}, sessionId);
  return { browserContextId, targetId, sessionId };
}
async function login(user) {
  const page = await newPage();
  await goto(page, '/trash'); await waitText(page, 'Sign in');
  await fill(page, '#login-identifier', user.username); await fill(page, '#login-password', password); await click(page, 'Sign in');
  try { await waitText(page, 'Manage only documents and workspaces'); } catch (error) { console.error('LOGIN DOM', await body(page)); console.error('BROWSER EXCEPTIONS', JSON.stringify(cdp.events.filter(e=>e.method==='Runtime.exceptionThrown'))); throw error; }
  return page;
}
async function createDoc(page, title, content = {}) { return (await api(page, '/documents', 'POST', { title, content })).document; }
async function openDoc(page, id, editable = true) {
  await goto(page, `/documents/${id}`);
  await eventually(() => evaluate(page, `!!document.querySelector('.ProseMirror[contenteditable="${editable}"]') && [...document.querySelectorAll('.document-title-status [role="status"]')].some(e => e.textContent === 'Saved')`), `document ${id} ready`);
}
async function type(page, text) {
  await evaluate(page, `document.querySelector('.ProseMirror').focus()`);
  await cdp.send('Input.insertText', { text }, page.sessionId);
}
async function saved(page) { await eventually(() => evaluate(page, `[...document.querySelectorAll('.document-title-status [role="status"]')].some(e => e.textContent === 'Saved')`), 'persistence acknowledgement'); }
const docText = page => evaluate(page, `document.querySelector('.ProseMirror')?.textContent ?? ''`);
const grant = (page, id, user, permission) => api(page, `/authorization/documents/${id}/permissions`, 'POST', { userId: user.id, permission });
async function workspace(page, name) { return (await api(page, '/workspaces', 'POST', { name })).workspace; }

try {
  const hashed = await hashPassword(password);
  fixtures = true;
  for (const role of ['owner', 'editor', 'viewer']) {
    const user = { id: randomUUID(), username: `e2e_${role}_${randomUUID().slice(0,8)}`, role }; users.push(user);
    await transaction(async client => {
      await client.query('INSERT INTO users(id,username,email,email_verified,identity_color) VALUES($1,$2,$3,true,$4)', [user.id, user.username, `${user.id}@lifecycle.invalid`, role === 'owner' ? '#123456' : role === 'editor' ? '#654321' : '#234567']);
      await client.query('INSERT INTO password_credentials(user_id,password_hash) VALUES($1,$2)', [user.id, hashed]);
    });
  }
  server = createServer(app);
  transport = realtime.attachRealtimeTransport(server, {
    persist: async (...args) => { if (args[0] === failedDocument) { failedDocument = null; throw new Error('E2E persistence failure'); } if (gate && args[0] === gate.id) { gate.entered = true; await gate.promise; } return persistCollaborationState(...args); },
    publish: (...args) => { if (args[1] === publicationFailure) { publicationFailure = null; throw new Error('E2E publication failure'); } return realtime.publishAuthorized(...args); },
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(18766, 'localhost', resolve); });
  vite = spawn(process.execPath, [path.join(root, 'frontend/node_modules/vite/bin/vite.js'), '--host', 'localhost', '--port', '18765', '--strictPort'], { cwd: path.join(root, 'frontend'), env: { ...process.env, VITE_API_BASE_URL: backendOrigin + '/api', VITE_REALTIME_URL: backendOrigin }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let viteLog = ''; vite.stdout.on('data', d => { viteLog += d }); vite.stderr.on('data', d => { viteLog += d });
  await eventually(async () => { if (vite.exitCode !== null) throw new Error(viteLog); try { return (await fetch(frontendOrigin)).ok; } catch { return false; } }, 'frontend ready');
  profile = await mkdtemp(path.join(tmpdir(), 'god-notes-e2e-'));
  chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless', '--disable-gpu', '--disable-background-networking', '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore', windowsHide: true });
  const port = await eventually(async () => { try { return Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); } catch { return false; } }, 'Chrome debugging');
  const browser = await (await fetch(`http://localhost:${port}/json/version`)).json();
  const ws = new WebSocket(browser.webSocketDebuggerUrl); await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); }); cdp = new CDP(ws);
  const owner = await login(users[0]), editor = await login(users[1]), viewer = await login(users[2]);
  const cases = {
    registrationaudit: async () => {
      const { runRegistrationAudit } = await import('../../frontend/tests/security-audit.e2e.mjs');
      await runRegistrationAudit({ cdp, newPage, goto, fill, click, evaluate, eventually, api, check, users, pool });
    },
    passwordsetup: async () => {
      const { runPasswordSetup } = await import('../../frontend/tests/password-setup.e2e.mjs');
      await runPasswordSetup({ cdp, root: artifactRoot, newPage, goto, fill, click, evaluate, eventually, api, check, pool, transaction, users, frontendOrigin, backendOrigin });
    },
    titleautosave: async () => {
      const { runTitleAutosave } = await import('../../frontend/tests/title-autosave.e2e.mjs');
      await runTitleAutosave({ owner, editor, viewer, users, cdp, root: process.env.E2E_TITLE_ARTIFACT_ROOT ? path.resolve(process.env.E2E_TITLE_ARTIFACT_ROOT) : artifactRoot, createDoc, grant, openDoc, type, saved, evaluate, eventually, fill, click, goto, check, api, transport, realtime });
    },
    editorux: async () => {
      const { runEditorUx } = await import('../../frontend/tests/editor-ux.e2e.mjs');
      await runEditorUx({ owner, editor, viewer, users, cdp, root: artifactRoot, createDoc, grant, openDoc, type, saved, evaluate, eventually, fill, click, goto, check });
    },
    polish: async () => {
      const ws = await workspace(owner, 'Design review workspace');
      const doc = await createDoc(owner, 'Quarterly planning notes');
      await api(owner, `/workspaces/${ws.id}/documents`, 'POST', { documentId: doc.id });
      await api(owner, `/workspaces/${ws.id}/members`, 'POST', { userId: users[1].id, role: 'EDITOR' });
      const shots = path.join(artifactRoot, 'docs/screenshots/ui-polish');
      await mkdir(shots, {recursive: true});
      const screenshot = async name => {
        await delay(250);
        const {data} = await cdp.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: true}, owner.sessionId);
        await writeFile(path.join(shots, name + '.png'), Buffer.from(data, 'base64'));
      };
      for (const theme of ['light', 'dark']) {
        await cdp.send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: theme}]}, owner.sessionId);
        await cdp.send('Emulation.setDeviceMetricsOverride', {width: 1280, height: 900, deviceScaleFactor: 1, mobile: false}, owner.sessionId);
        await goto(owner, `/workspaces/${ws.id}`); await waitText(owner, doc.title);
        await screenshot(`workspace-${theme}`);
        assert.ok(!(await body(owner)).includes('Trash workspace'));
        await goto(owner, '/documents'); await waitText(owner, doc.title);
        await evaluate(owner, `document.querySelector('.action-menu summary').click()`);
        await screenshot(`document-menu-${theme}`);
        await click(owner, 'Move to trash');
        await eventually(() => evaluate(owner, `!!document.querySelector('[role="alertdialog"]')`), 'dialog opens');
        assert.ok(await evaluate(owner, `document.getElementById('root').inert && document.querySelector('[role="alertdialog"]').contains(document.activeElement)`));
        const surface = await evaluate(owner, `getComputedStyle(document.querySelector('.lifecycle-dialog')).backgroundColor`);
        assert.ok(surface !== 'rgba(0, 0, 0, 0)' && surface !== 'transparent');
        await screenshot(`confirmation-${theme}`);
        await cdp.send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'Tab', code: 'Tab', modifiers: 8, windowsVirtualKeyCode: 9}, owner.sessionId);
        assert.ok(await evaluate(owner, `document.querySelector('[role="alertdialog"]').contains(document.activeElement)`));
        await cdp.send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27}, owner.sessionId);
        await eventually(() => evaluate(owner, `!document.querySelector('[role="alertdialog"]') && !document.getElementById('root').inert && document.activeElement.tagName === 'SUMMARY'`), 'focus restored');
        await cdp.send('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 1, mobile: true}, owner.sessionId);
        await goto(owner, `/workspaces/${ws.id}`); await waitText(owner, doc.title);
        assert.ok(await evaluate(owner, `document.documentElement.scrollWidth <= innerWidth`));
        await screenshot(`workspace-mobile-${theme}`);
        await goto(owner, '/documents'); await waitText(owner, doc.title);
        await click(owner, 'Move to trash'); await screenshot(`confirmation-mobile-${theme}`); await click(owner, 'Cancel');
      }
      await openDoc(owner, doc.id);
      await grant(owner, doc.id, users[2], 'VIEWER');
      await click(owner, 'Share'); await waitText(owner, users[2].username);
      await click(owner, 'Remove');
      await eventually(() => evaluate(owner, `!!document.querySelector('[role="alertdialog"]')`), 'nested sharing confirmation');
      assert.ok(await evaluate(owner, `document.querySelector('[aria-label="Share document"][role="dialog"]').inert && document.querySelector('[role="alertdialog"]').contains(document.activeElement)`));
      await screenshot('share-confirmation-mobile-dark');
      await cdp.send('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27}, owner.sessionId);
      await eventually(() => evaluate(owner, `!document.querySelector('[role="alertdialog"]') && !document.querySelector('[aria-label="Share document"][role="dialog"]').inert`), 'nested confirmation returns to sharing');
      await cdp.send('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27}, owner.sessionId);
      await eventually(() => evaluate(owner, `!document.querySelector('[aria-label="Share document"][role="dialog"]') && !document.getElementById('root').inert`), 'sharing closes and releases background');
      await api(owner, `/documents/${doc.id}`, 'DELETE');
      await goto(owner, '/documents');
      await eventually(() => evaluate(owner, `!!document.querySelector('.documents-page') && !document.querySelector('section[aria-busy="true"]')`), 'normal list loads');
      assert.ok(!(await evaluate(owner, `!!document.querySelector('a[href="/documents/${doc.id}"]')`)));
      await goto(owner, `/workspaces/${ws.id}`); await waitText(owner, doc.title);
      await goto(owner, '/trash'); await waitText(owner, doc.title);
      check(true, 'Light/dark desktop/mobile screenshots: opaque dialogs, inert background, focus trap/restore, responsive workspace, personal trash separation and workspace access');
    },
    auth: async () => {
      for (let i = 0; i < 3; i++) { const page = [owner, editor, viewer][i]; assert.equal((await api(page, '/users/me')).user.id, users[i].id); }
      check(true, 'Three isolated sessions authenticate through the real login form and protected redirect');
      assert.equal(await evaluate(owner, 'document.cookie.includes("access_token")'), false);
      const cookies = await cdp.send('Storage.getCookies', { browserContextId: owner.browserContextId });
      assert.ok(cookies.cookies.some(c => c.name === 'access_token' && c.httpOnly));
      check(true, 'HttpOnly cookies are isolated and unavailable to frontend JavaScript');
      const anonymous = await newPage(); await goto(anonymous, '/documents'); await waitText(anonymous, 'Sign in');
      check(true, 'Unauthenticated protected navigation redirects to login');
      const harness = await newPage(); await goto(harness, '/tests/collaboration-browser.html');
      await eventually(() => evaluate(harness, `document.body.dataset.result === 'passed'`), 'existing binding harness');
      check(true, 'Existing browser harness passes all ten binding checks');
    },
    editing: async () => {
      await goto(owner, '/documents'); await click(owner, '+ New Document'); await fill(owner, '#new-document-title', 'E2E rich document'); await click(owner, 'Create');
      const id = await eventually(() => evaluate(owner, `location.pathname.match(/^\\/documents\\/([a-f0-9-]+)$/)?.[1]`), 'created document route');
      await openDoc(owner, id); await type(owner, 'Rich content'); await saved(owner);
      // Native selection and the actual toolbar create a formatted rich-text span.
      await evaluate(owner, `(() => { const text = document.querySelector('.ProseMirror p').firstChild; const range = document.createRange(); range.selectNodeContents(text); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); document.querySelector('.ProseMirror').focus() })()`);
      await delay(120); await click(owner, 'Bold'); await saved(owner);
      await fill(owner, '#document-title', 'E2E rich renamed'); await saved(owner);
      const persisted = (await api(owner, `/documents/${id}`)).document;
      assert.equal(persisted.title, 'E2E rich renamed'); assert.ok(JSON.stringify(persisted.content).includes('strong'));
      await openDoc(owner, id); assert.equal(await docText(owner), 'Rich content');
      assert.ok(await evaluate(owner, `!!document.querySelector('.ProseMirror strong')`));
      check(true, 'UI creation, rich formatting, title autosave and reload preserve persisted content');
    },
    collaboration: async () => {
      const doc = await createDoc(owner, 'E2E concurrent'); await grant(owner, doc.id, users[1], 'EDITOR'); await grant(owner, doc.id, users[2], 'VIEWER');
      await Promise.all([openDoc(owner, doc.id), openDoc(editor, doc.id), openDoc(viewer, doc.id, false)]);
      await eventually(() => evaluate(owner, `!!document.querySelector('.document-collaborator[aria-label="${users[1].username}"]')`), 'editor presence avatar');
      await eventually(() => evaluate(editor, `!!document.querySelector('.document-collaborator[aria-label="${users[2].username}"]')`), 'viewer presence avatar');
      await Promise.all([type(owner, 'owner '), type(editor, 'editor ')]); await Promise.all([saved(owner), saved(editor)]);
      await eventually(async () => { const a = await docText(owner), b = await docText(editor), c = await docText(viewer); return a.includes('owner') && a.includes('editor') && a === b && b === c; }, 'convergence');
      check(true, 'Concurrent authenticated editors converge with the live read-only viewer and presence');
      // Presence can insert a non-text cursor widget as the first child. Select
      // the paragraph, not that widget, so this fixture always selects text.
      await evaluate(editor, `(() => {const el = document.querySelector('.ProseMirror'); el.focus(); const r=document.createRange(); r.selectNodeContents(el.querySelector('p')); const s=getSelection(); s.removeAllRanges(); s.addRange(r)})()`);
      await eventually(() => evaluate(editor, `getSelection().toString().length > 0`), 'nonempty remote selection fixture');
      await eventually(() => evaluate(owner, `!!document.querySelector('[aria-label="${users[1].username} cursor"]')`), 'remote cursor');
      await eventually(() => evaluate(owner, `!!document.querySelector('.ProseMirror span[style*="background-color"]')`), 'remote selection highlight');
      assert.equal(await evaluate(owner, `document.querySelector('[aria-label="${users[1].username} cursor"]').style.borderLeftColor`), 'rgb(101, 67, 33)');
      check(true, 'Real cursor and selection updates render with server identity colors');
    },
    recovery: async () => {
      const doc = await createDoc(owner, 'E2E recovery'); await openDoc(owner, doc.id);
      failedDocument = doc.id; await type(owner, 'recoverable '); await waitText(owner, 'Retry unsaved update');
      assert.ok(!(await api(owner, `/documents/${doc.id}`)).document.content.content);
      await click(owner, 'Retry unsaved update'); await saved(owner);
      check(true, 'Failed persistence remains unsaved; explicit same-epoch retry commits the edit');
      publicationFailure = doc.id; await type(owner, 'committed '); await saved(owner);
      await eventually(async () => (await docText(owner)).includes('committed'), 'publication reset');
      check(true, 'Committed publication failure obtains authoritative state without a forbidden result');
      let release; const promise = new Promise(resolve => {release = resolve}); gate = { id: doc.id, promise, release };
      await type(owner, 'pending '); await waitText(owner, 'Pending');
      await eventually(() => gate.entered, 'pending persistence in flight');
      for (const socket of transport.io.sockets.sockets.values()) {
        if (socket.data.actor?.userId === users[0].id) socket.conn.close();
      }
      await waitText(owner, 'recoverable draft is retained');
      gate.release(); gate = null;
      await waitText(owner, 'Compare it with the server document');
      check(true, 'Disconnect with a pending edit retains a separate draft through authoritative reconnect');
      await confirm(owner, 'Restore draft as a new edit', 'Replace server content with retained draft');
      await saved(owner);
      check(true, 'Explicit draft recovery commits as a new edit after reset');
    },
    permissions: async () => {
      const doc = await createDoc(owner, 'E2E revocation'); await grant(owner, doc.id, users[1], 'EDITOR'); await grant(owner, doc.id, users[2], 'VIEWER');
      await openDoc(editor, doc.id); await openDoc(viewer, doc.id, false);
      check(!(await evaluate(viewer, `!!document.querySelector('[aria-label="Formatting"]')`)), 'Viewer sees a read-only editor without formatting actions');
      await api(owner, `/authorization/documents/${doc.id}/permissions/${users[1].id}`, 'DELETE');
      await type(editor, 'must not persist'); await waitText(editor, 'Editing stopped');
      assert.equal(JSON.stringify((await api(owner, `/documents/${doc.id}`)).document.content), '{}');
      await api(editor, `/documents/${doc.id}`, 'GET', undefined, 403);
      check(true, 'Live direct-grant revocation rejects editing, retains draft and denies subsequent reads');
    },
    personal: async () => {
      const doc = await createDoc(owner, 'E2E personal trash'); await grant(owner, doc.id, users[2], 'VIEWER'); await openDoc(owner, doc.id);
      await confirm(owner, 'Move to trash'); await waitAction(owner, 'Restore document');
      await api(viewer, `/documents/${doc.id}`, 'GET', undefined, 403);
      check(true, 'Personal trash revokes direct access and refreshes owner editor state');
      await goto(owner, '/trash'); await waitText(owner, doc.title); await confirm(owner, 'Restore document');
      await eventually(async () => !(await body(owner)).includes(doc.title), 'restored row removed');
      await api(viewer, `/documents/${doc.id}`, 'GET', undefined, 403);
      check(true, 'Dedicated Trash restores and refreshes its list without recreating grants');
      await openDoc(owner, doc.id); await confirm(owner, 'Move to trash'); await goto(owner, '/trash'); await waitText(owner, doc.title);
      await confirm(owner, 'Permanently remove personal ownership');
      await eventually(async () => !(await body(owner)).includes(doc.title), 'removed row disappears');
      const state = (await pool.query('SELECT document_state,owner_id,orphaned_at FROM documents WHERE id=$1', [doc.id])).rows[0];
      assert.equal(state.document_state, 'ORPHANED'); assert.equal(state.owner_id, null); assert.ok(state.orphaned_at);
      check(true, 'Personal permanent removal leaves ownerless content in seven-day orphan retention');
    },
    workspaces: async () => {
      const ws = await workspace(owner, 'E2E workspace'), doc = await createDoc(owner, 'E2E shared survivor');
      await api(owner, `/workspaces/${ws.id}/members`, 'POST', { userId: users[1].id, role: 'EDITOR' });
      await api(owner, `/workspaces/${ws.id}/documents`, 'POST', { documentId: doc.id });
      await goto(owner, `/workspaces/${ws.id}`); await waitText(owner, doc.title);
      await confirm(owner, 'Remove from workspace'); await waitText(owner, 'Document association removed.');
      assert.ok(await evaluate(owner, `document.querySelector('[aria-label="Removed associations"]').textContent.includes(${JSON.stringify(doc.title)})`));
      await confirm(owner, 'Restore association'); await waitText(owner, 'Document association restored.');
      check(true, 'Workspace association removal/restoration refreshes separate active and removed lists');
      await click(owner, '\u2699 Settings'); await confirm(owner, 'Trash workspace'); await goto(owner, '/workspaces'); await eventually(() => evaluate(owner, `!document.querySelector('section[aria-busy="true"]')`), 'normal workspace list loads'); assert.ok(!(await body(owner)).includes(ws.name)); await goto(owner, '/trash?tab=workspaces'); await waitAction(owner, 'Restore workspace');
      await api(editor, `/workspaces/${ws.id}/documents`, 'GET', undefined, 403);
      await goto(owner, '/trash?tab=workspaces'); await waitText(owner, ws.name); await confirm(owner, 'Restore workspace');
      check((await api(editor, `/workspaces/${ws.id}/documents`)).documents.some(d => d.id === doc.id), 'Workspace trash suspends access; Trash restoration preserves memberships and associations');
      await goto(owner, `/workspaces/${ws.id}`); await waitText(owner, '\u2699 Settings'); await click(owner, '\u2699 Settings'); await confirm(owner, 'Trash workspace');
      await goto(owner, '/trash?tab=workspaces'); await waitText(owner, ws.name); await confirm(owner, 'Permanently delete workspace');
      await api(owner, `/workspaces/${ws.id}`, 'GET', undefined, 403);
      assert.equal((await api(owner, `/documents/${doc.id}`)).document.ownerId, users[0].id);
      check(true, 'Workspace permanent deletion refreshes Trash and preserves personally owned documents');
      const adoptWs = await workspace(owner, 'E2E adoption'), orphanDoc = await createDoc(owner, 'E2E explicit orphan');
      await api(owner, `/workspaces/${adoptWs.id}/documents`, 'POST', { documentId: orphanDoc.id });
      await api(owner, `/documents/${orphanDoc.id}`, 'DELETE'); await api(owner, `/documents/${orphanDoc.id}/permanent`, 'DELETE');
      await api(owner, `/workspaces/${adoptWs.id}/documents/${orphanDoc.id}`, 'DELETE');
      await api(owner, `/workspaces/${adoptWs.id}/documents/${orphanDoc.id}/restore`, 'POST', undefined, 409);
      await goto(owner, `/workspaces/${adoptWs.id}`); await waitAction(owner, 'Adopt orphaned document'); await confirm(owner, 'Adopt orphaned document');
      const adopted = (await api(owner, `/documents/${orphanDoc.id}`)).document; assert.equal(adopted.documentState, 'ACTIVE'); assert.equal(adopted.ownerId, null);
      check(true, 'Ordinary association restore cannot bypass explicit historical orphan adoption');
    },
    attachment: async () => {
      const ws = await workspace(editor, 'E2E attachment'), owned = await createDoc(editor, 'E2E owned source'), edited = await createDoc(owner, 'E2E editor source'), viewed = await createDoc(owner, 'E2E viewer source'), denied = await createDoc(owner, 'E2E denied source');
      await grant(owner, edited.id, users[1], 'EDITOR'); await grant(owner, viewed.id, users[1], 'VIEWER');
      await goto(editor, `/workspaces/${ws.id}`); await click(editor, '+ Attach document'); await waitText(editor, owned.title); await waitText(editor, edited.title);
      assert.ok(!(await evaluate(editor, `document.querySelector('[aria-label="Attach document"]').textContent`)).includes(viewed.title));
      assert.ok(!(await evaluate(editor, `document.querySelector('[aria-label="Attach document"]').textContent`)).includes(denied.title));
      await evaluate(editor, `(() => {const buttons=[...document.querySelectorAll('[aria-label="Attach document"] button')]; buttons.find(b=>b.textContent.includes(${JSON.stringify(edited.title)})).click()})()`);
      await confirm(editor, 'Attach document'); await waitText(editor, 'Document attached to workspace.');
      await api(editor, `/workspaces/${ws.id}/documents`, 'POST', { documentId: owned.id });
      await api(editor, `/workspaces/${ws.id}/documents`, 'POST', { documentId: viewed.id }, 403);
      await api(editor, `/workspaces/${ws.id}/documents`, 'POST', { documentId: denied.id }, 403);
      await api(owner, `/workspaces/${ws.id}/documents`, 'POST', { documentId: denied.id }, 403);
      check(true, 'LC-D11 attachment permits source owner/editor plus destination manager and rejects viewer/no-access/nonmanager');
    },
    boundaries: async () => {
      const ws = await workspace(editor, 'E2E workspace authority'), doc = await createDoc(owner, 'E2E accessible foreign trash');
      await grant(owner, doc.id, users[1], 'EDITOR');
      await api(editor, `/workspaces/${ws.id}/members`, 'POST', { userId: users[0].id, role: 'EDITOR' });
      await api(editor, `/workspaces/${ws.id}/documents`, 'POST', { documentId: doc.id });
      await api(owner, `/documents/${doc.id}`, 'DELETE');
      await Promise.all([openDoc(owner, doc.id), openDoc(editor, doc.id)]);
      await type(owner, 'workspace owner authority '); await saved(owner);
      check((await docText(owner)).includes('workspace owner authority'), 'Personal owner independently retains workspace EDITOR authority on OWNER_TRASHED content');
      await goto(editor, '/trash');
      await waitText(editor, 'Manage only documents and workspaces');
      await eventually(() => evaluate(editor, `!document.querySelector('section[aria-busy="true"]')`), 'foreign trash list loads');
      assert.ok(!(await body(editor)).includes(doc.title));
      await goto(owner, '/trash'); await waitText(owner, doc.title);
      check(true, 'Trash lists only personally owned documents despite workspace access to another owner trash');
      await api(editor, `/workspaces/${ws.id}`, 'DELETE');
      await openDoc(owner, doc.id, false);
      check(true, 'Workspace trash removes independent editing authority while preserving personal owner viewing');
    },
    switching: async () => {
      const a = await createDoc(owner, 'E2E switch A'), b = await createDoc(owner, 'E2E switch B'); await grant(owner, a.id, users[1], 'EDITOR');
      await openDoc(owner, a.id); await type(owner, 'A only'); await saved(owner);
      await openDoc(editor, a.id); await goto(owner, '/documents'); await waitText(owner, 'E2E switch B');
      await evaluate(owner, `document.querySelector('a[href="/documents/${b.id}"]').click()`);
      await eventually(() => evaluate(owner, `document.querySelector('.ProseMirror')?.getAttribute('contenteditable') === 'true'`), 'switched editor');
      await type(editor, 'remote A'); await saved(editor); await type(owner, 'B only'); await saved(owner);
      assert.equal(await docText(owner), 'B only'); assert.ok(!(await docText(editor)).includes('B only'));
      const { realtimeSessionRegistry } = realtime;
      assert.equal(realtimeSessionRegistry.connectionsIn(b.id), 1);
      check(true, 'Client-side document switching detaches the old session without stale content or cross-document writes');
    },
    config: async () => {
      const original = process.env.NODE_ENV; process.env.NODE_ENV = 'production'; let options; setAccessTokenCookie({cookie: (_name, _value, attributes) => {options=attributes}}, 'configuration-probe'); process.env.NODE_ENV = original;
      assert.equal(options.httpOnly, true); assert.equal(options.secure, true); assert.equal(options.sameSite, 'none'); assert.equal(options.path, '/');
      const headers = await fetch(backendOrigin + '/api/health', { headers: { Origin: frontendOrigin } });
      assert.equal(headers.headers.get('access-control-allow-origin'), frontendOrigin); assert.equal(headers.headers.get('access-control-allow-credentials'), 'true');
      check(true, 'Production cookie attributes and actual local credentialed CORS match configured origins');
    },
  };
  for (const [name, run] of Object.entries(cases)) {
    if (selected.size && !selected.has(name)) continue;
    console.log(`CASE ${name}`);
    try { await run(); }
    catch (error) {
      gate?.release(); gate = null; failedDocument = null; publicationFailure = null;
      errors.push({ name, message: error.stack });
      console.error(`FAIL ${name}: ${error.message}`);
      for (const [label, page] of [['owner', owner], ['editor', editor], ['viewer', viewer]]) console.error(`DOM ${label}: ${(await body(page).catch(() => '')).slice(-2200)}`);
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, owner.sessionId).catch(() => {});
    }
  }
  console.log(JSON.stringify({ passedChecks: checks.length, failures: errors.map(e => ({ name: e.name, message: e.message })) }, null, 2));
  if (errors.length) process.exitCode = 1;
} finally {
  gate?.release();
  if (cdp) { await cdp.send('Browser.close').catch(() => {}); cdp.ws.close(); }
  chrome?.kill(); vite?.kill();
  await transport?.cleanup();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  if (fixtures) {
    const ids = users.map(user => user.id);
    await transaction(async client => {
      await client.query('DELETE FROM workspaces WHERE owner_id=ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM documents WHERE created_by=ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [ids]);
    });
    for (const [table, column] of [['workspaces', 'owner_id'], ['documents', 'created_by'], ['users', 'id']]) assert.equal((await pool.query(`SELECT id FROM ${table} WHERE ${column}=ANY($1::uuid[])`, [ids])).rowCount, 0);
    console.log('All E2E user/document/workspace fixtures removed and cleanup verified.');
  }
  await pool.end();
  if (profile) {
    const resolved = path.resolve(profile), intended = path.resolve(tmpdir()) + path.sep;
    assert.ok(resolved.startsWith(intended) && path.basename(resolved).startsWith('god-notes-e2e-'));
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}
