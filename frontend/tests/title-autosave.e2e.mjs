import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Real app, real database transactions and sockets. Fetch gates model delayed
// requests/lost responses without changing production service behavior.
export async function runTitleAutosave({ owner, editor, viewer, users, cdp, root, createDoc, grant, openDoc, type, saved, evaluate, eventually, fill, click, goto, check, api, transport, realtime }) {
  const shots = path.join(root, 'docs/screenshots/title-autosave');
  await mkdir(shots, { recursive: true });
  const snapshot = async name => {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, owner.sessionId);
    await writeFile(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const value = page => evaluate(page, `document.querySelector('#document-title').value`);
  const blur = page => evaluate(page, `document.querySelector('#document-title').dispatchEvent(new FocusEvent('focusout', { bubbles: true }))`);
  const instrument = page => evaluate(page, `(() => {
    const original = window.fetch.bind(window);
    window.titleCalls = []; window.activeTitleRequests = 0; window.maxTitleRequests = 0; window.titleMode = 'normal';
    window.fetch = async (input, options) => {
      if (options?.method !== 'PATCH' || !options.body || !JSON.parse(options.body).titleOnly) return original(input, options);
      window.titleCalls.push(JSON.parse(options.body)); window.activeTitleRequests++;
      window.maxTitleRequests = Math.max(window.maxTitleRequests, window.activeTitleRequests);
      const mode = window.titleMode;
      try {
        if (mode === 'hold') await new Promise(resolve => { window.releaseTitle = resolve });
        if (mode === 'fail') throw new TypeError('Simulated connection failure');
        const response = await original(input, options);
        if (mode === 'lost-response') throw new TypeError('Simulated lost committed response');
        return response;
      } finally { window.activeTitleRequests-- }
    };
  })()`);
  const release = page => evaluate(page, `window.titleMode = 'normal'; window.releaseTitle?.()`);
  const beginTitle = async (page, title) => { await fill(page, '#document-title', title); await blur(page); };
  const persisted = async id => (await api(owner, `/documents/${id}`)).document;

  const doc = await createDoc(owner, 'Automatic title persistence', { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Write together without stopping to save a title.' }] }] });
  await grant(owner, doc.id, users[1], 'EDITOR'); await grant(owner, doc.id, users[2], 'VIEWER');
  await openDoc(owner, doc.id); await openDoc(editor, doc.id); await openDoc(viewer, doc.id, false);
  await instrument(owner);
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }, owner.sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }, owner.sessionId);
  await fill(owner, '#document-title', 'First draft'); await wait(400); await fill(owner, '#document-title', '  Quarterly planning  ');
  await wait(400); assert.equal((await persisted(doc.id)).title, doc.title);
  await saved(owner); assert.equal((await persisted(doc.id)).title, 'Quarterly planning');
  assert.equal(await value(owner), 'Quarterly planning');
  assert.deepEqual(await evaluate(owner, 'titleCalls'), [{ title: 'Quarterly planning', expectedTitle: doc.title, titleOnly: true }]);
  await eventually(async () => (await value(editor)) === 'Quarterly planning' && (await value(viewer)) === 'Quarterly planning', 'remote title convergence');
  await snapshot('desktop-saved');
  check(true, '800ms debounce coalesces typing, normalizes titles and synchronizes editors/viewers without browser content snapshots');

  await evaluate(owner, `window.originalEditor = document.querySelector('.ProseMirror'); window.originalDesc = originalEditor.pmViewDesc; window.titleMode = 'hold'`);
  const epoch = realtime.realtimeSessionRegistry.getSession(doc.id).epoch;
  await beginTitle(owner, 'Pending rename');
  await eventually(() => evaluate(owner, 'activeTitleRequests === 1'), 'blur starts a title request');
  await snapshot('desktop-saving');
  assert.ok(await evaluate(owner, `!document.querySelector('[aria-label="Bold"]').disabled && document.querySelector('.ProseMirror').contentEditable === 'true' && !document.querySelector('#document-title').readOnly`));
  await fill(owner, '#document-title', 'Newest rename');
  await type(owner, 'Concurrent body ');
  await eventually(async () => JSON.stringify((await persisted(doc.id)).content).includes('Concurrent body'), 'body persists during held title save');
  await evaluate(owner, `(() => { const el = document.querySelector('.ProseMirror p'); const text = el.firstChild; const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, 10); const s = getSelection(); s.removeAllRanges(); s.addRange(range); document.querySelector('.ProseMirror').focus() })()`);
  await wait(150); await click(owner, 'Bold');
  await eventually(async () => JSON.stringify((await persisted(doc.id)).content).includes('strong'), 'formatting persists during title save');
  await release(owner); await saved(owner);
  assert.equal((await persisted(doc.id)).title, 'Newest rename');
  assert.equal(await evaluate(owner, 'maxTitleRequests'), 1);
  assert.ok(await evaluate(owner, `originalEditor === document.querySelector('.ProseMirror') && originalDesc === originalEditor.pmViewDesc`));
  assert.equal(realtime.realtimeSessionRegistry.getSession(doc.id).epoch, epoch);
  const calls = await evaluate(owner, 'titleCalls');
  assert.deepEqual(calls.slice(-2).map(c => [c.title, c.expectedTitle]), [['Pending rename', 'Quarterly planning'], ['Newest rename', 'Pending rename']]);
  check(true, 'Blur flushes immediately; requests serialize while newer input, body edits and formatting remain available without editor/epoch replacement');

  const old = await persisted(doc.id);
  for (const socket of transport.io.sockets.sockets.values()) {
    if (socket.data.actor?.userId === users[0].id) socket.emit('document:title', { documentId: doc.id, title: 'Stale event', titleVersion: '1:1' });
  }
  await wait(150); assert.equal(await value(owner), old.title);
  await evaluate(owner, `window.titleMode = 'hold'`); await beginTitle(owner, 'My retained title');
  await eventually(() => evaluate(owner, 'activeTitleRequests === 1'), 'held competing rename');
  await beginTitle(editor, 'Collaborator title'); await saved(editor);
  await release(owner);
  await eventually(() => evaluate(owner, `document.querySelector('.document-title-status').textContent.includes('Title conflict')`), 'explicit title conflict');
  assert.equal(await value(owner), 'My retained title'); assert.equal((await persisted(doc.id)).title, 'Collaborator title');
  await snapshot('desktop-conflict');
  await click(owner, 'Keep my title'); await saved(owner);
  assert.equal((await persisted(doc.id)).title, 'My retained title');
  check(true, 'Out-of-order metadata is ignored; competing renames preserve local drafts and require explicit conflict resolution');

  await evaluate(owner, `window.titleMode = 'lost-response'`); const beforeLost = await evaluate(owner, 'titleCalls.length');
  await beginTitle(owner, 'Confirmed after response loss'); await saved(owner);
  assert.equal((await persisted(doc.id)).title, 'Confirmed after response loss');
  assert.equal(await evaluate(owner, 'titleCalls.length'), beforeLost + 1);
  await evaluate(owner, `window.titleMode = 'fail'`); await beginTitle(owner, 'Retry retained title');
  await eventually(() => evaluate(owner, `document.querySelector('.document-title-status').textContent.includes('Title not saved')`), 'unconfirmed save indicator');
  await evaluate(owner, `window.titleMode = 'normal'`); await click(owner, 'Retry title'); await saved(owner);
  assert.equal((await persisted(doc.id)).title, 'Retry retained title');
  check(true, 'Lost committed responses reconcile without replay; failed saves retain drafts and recheck the server before retry');

  await evaluate(owner, `window.titleMode = 'hold'`); await beginTitle(owner, 'Navigation flush');
  await eventually(() => evaluate(owner, 'activeTitleRequests === 1'), 'pending navigation write');
  await click(owner, 'Documents'); await wait(100);
  assert.ok(await evaluate(owner, `location.pathname === '/documents/${doc.id}'`));
  await release(owner); await eventually(() => evaluate(owner, `location.pathname === '/documents' && !document.querySelector('.ProseMirror')`), 'navigation after title confirmation');
  assert.equal((await persisted(doc.id)).title, 'Navigation flush');
  await openDoc(owner, doc.id); await fill(owner, '#document-title', ''); await click(owner, 'Documents');
  await eventually(() => evaluate(owner, `!!document.querySelector('[role="alertdialog"]')`), 'navigation guards an invalid title');
  await click(owner, 'Cancel'); assert.equal(await value(owner), '');
  await beginTitle(owner, 'Navigation resolved'); await saved(owner);
  check(true, 'Navigation flushes pending titles before leaving and retains invalid drafts when navigation is cancelled');

  await instrument(owner); await evaluate(owner, `window.titleMode = 'hold'`); await beginTitle(owner, 'Recovered after refresh');
  await eventually(() => evaluate(owner, 'activeTitleRequests === 1'), 'pending refresh write');
  await evaluate(owner, `window.refreshMarker = true; document.querySelector('#document-title').focus()`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }, owner.sessionId);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }, owner.sessionId);
  const unloads = cdp.events.filter(e => e.method === 'Page.javascriptDialogOpening').length;
  await cdp.send('Page.reload', {}, owner.sessionId);
  await eventually(() => evaluate(owner, `!window.refreshMarker && !!document.querySelector('#document-title') && document.querySelector('.document-title-status').textContent.includes('Retry title')`), 'retained title after reload');
  assert.equal(await value(owner), 'Recovered after refresh');
  assert.ok(cdp.events.filter(e => e.method === 'Page.javascriptDialogOpening').length > unloads, 'browser unload guard fires for pending titles');
  await click(owner, 'Retry title'); await saved(owner);
  assert.equal((await persisted(doc.id)).title, 'Recovered after refresh');
  check(true, 'Unresolved title drafts survive refresh and require reconciliation before recovery');

  const sessionEpoch = realtime.realtimeSessionRegistry.getSession(doc.id).epoch;
  for (const socket of transport.io.sockets.sockets.values()) if (socket.data.actor?.userId === users[0].id) socket.conn.close();
  await eventually(() => evaluate(owner, `document.querySelector('.document-title-status [role="status"]').textContent === 'Saved'`), 'title after reconnect');
  await beginTitle(editor, 'After reconnect'); await saved(editor);
  await eventually(async () => (await value(owner)) === 'After reconnect', 'title convergence after reconnect');
  assert.equal(realtime.realtimeSessionRegistry.getSession(doc.id).epoch, sessionEpoch);
  await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, owner.sessionId);
  for (const socket of transport.io.sockets.sockets.values()) if (socket.data.actor?.userId === users[0].id) socket.conn.close();
  await eventually(() => evaluate(owner, `document.querySelector('.document-title-status').textContent.includes('reconnecting')`), 'disconnected title remains editable');
  await fill(owner, '#document-title', 'Offline local title');
  await beginTitle(editor, 'Remote edit while offline'); await saved(editor);
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, owner.sessionId);
  await eventually(() => evaluate(owner, `document.querySelector('.document-title-status').textContent.includes('Title conflict')`), 'reconnect preserves dirty title');
  assert.equal(await value(owner), 'Offline local title');
  await click(owner, 'Use saved title'); await saved(owner);
  assert.equal(await value(owner), 'Remote edit while offline');
  await beginTitle(editor, 'After reconnect'); await saved(editor);
  await eventually(async () => (await value(owner)) === 'After reconnect', 'remote title after resolving reconnect conflict');
  check(true, 'Dirty titles survive offline reconnect; Use saved title explicitly resolves the remote conflict');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, owner.sessionId);
  await wait(350);
  assert.ok(await evaluate(owner, 'document.documentElement.scrollWidth <= innerWidth'));
  await snapshot('mobile-saved');
  await api(owner, `/authorization/documents/${doc.id}/permissions/${users[1].id}`, 'DELETE');
  await beginTitle(editor, 'Revoked user draft');
  await eventually(() => evaluate(editor, `document.querySelector('#document-title').readOnly`), 'revoked title editing stops');
  assert.equal(await value(editor), 'Revoked user draft'); assert.equal((await persisted(doc.id)).title, 'After reconnect');
  assert.ok(await evaluate(viewer, `document.querySelector('#document-title').readOnly && !document.querySelector('[aria-label="Formatting"]')`));
  check(true, 'Reconnect title synchronization, mobile layout, permission revocation and viewer restrictions remain intact');
}
