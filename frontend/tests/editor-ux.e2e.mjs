import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Uses the existing real-app, identity-checked local database/Chrome runner.
export async function runEditorUx({ owner, editor, viewer, users, cdp, root, createDoc, grant, openDoc, type, saved, evaluate, eventually, fill, click, check }) {
  const stage = process.env.EDITOR_UX_STAGE || 'fix03';
  assert.ok(['before', 'fix01', 'fix03'].includes(stage));
  const doc = await createDoc(owner, 'Quarterly planning notes', { type: 'doc', content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'A little room to think' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Collect ideas, make decisions, and write together. Keep the focus on the next useful step.' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'This week: review the outline, gather feedback, and turn our notes into a shared plan.' }] },
  ] });
  await grant(owner, doc.id, users[1], 'EDITOR');
  await grant(owner, doc.id, users[2], 'VIEWER');
  await openDoc(owner, doc.id); await openDoc(editor, doc.id); await openDoc(viewer, doc.id, false);
  await eventually(() => evaluate(owner, `document.body.innerText.includes(${JSON.stringify(users[1].username)}) || !!document.querySelector('[aria-label=${JSON.stringify(users[1].username)}]')`), 'collaborator presence');
  const shots = path.resolve(root, process.env.E2E_EDITOR_SCREENSHOTS || 'docs/screenshots/editor-refinement');
  await mkdir(shots, { recursive: true });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }, owner.sessionId);
  for (const [size, width, height] of [['desktop', 1440, 1000], ['mobile', 390, 844]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: size === 'mobile' }, owner.sessionId);
    await new Promise(resolve => setTimeout(resolve, 200));
    if (stage !== 'before') assert.ok(await evaluate(owner, 'document.documentElement.scrollWidth <= innerWidth'), `${size} has no page overflow`);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, owner.sessionId);
    await writeFile(path.join(shots, `${stage}-${size}.png`), Buffer.from(data, 'base64'));
    if (stage === 'fix03') {
      await click(owner, 'Hide formatting toolbar');
      const collapsed = await cdp.send('Page.captureScreenshot', { format: 'png' }, owner.sessionId);
      await writeFile(path.join(shots, `${stage}-${size}-collapsed.png`), Buffer.from(collapsed.data, 'base64'));
      await click(owner, 'Show formatting toolbar');
    }
  }
  if (stage !== 'before') {
    assert.ok(await evaluate(owner, `!!document.querySelector('nav[aria-label="Document breadcrumb"] a[href="/documents"]') && !document.querySelector('.document-title-label')`));
    assert.ok(await evaluate(owner, `document.querySelector('#document-title').getAttribute('aria-label') === 'Document title'`));
    assert.ok(await evaluate(owner, `document.querySelectorAll('.document-collaborator').length === 3`));
    check(true, 'Compact header has breadcrumbs, an accessible editable title and identity-color collaborator avatars');
  }
  await fill(owner, '#document-title', 'Quarterly planning notes — reviewed');
  await saved(owner);
  await openDoc(owner, doc.id);
  assert.equal(await evaluate(owner, `document.querySelector('#document-title').value`), 'Quarterly planning notes — reviewed');
  check(true, 'Automatic title persistence survives reload');
  assert.ok(await evaluate(viewer, `document.querySelector('#document-title').readOnly && !document.querySelector('[aria-label="Formatting"]')`));
  assert.ok(await evaluate(owner, `!!document.querySelector('[aria-label="Personal document actions"]') && !!document.querySelector('[aria-label="Share document"]')`));
  await type(editor, 'Shared '); await saved(editor);
  await eventually(() => evaluate(owner, `document.querySelector('.ProseMirror').textContent.includes('Shared ')`), 'remote edit reaches owner');
  check(true, 'Viewer restrictions, lifecycle/share actions and real collaborative updates remain functional');
  if (stage === 'fix03') await toolbarChecks({ owner, editor, viewer, cdp, createDoc, openDoc, type, saved, evaluate, eventually, click, check });
}

async function toolbarChecks({ owner, editor, viewer, cdp, createDoc, openDoc, type, saved, evaluate, eventually, click, check }) {
  const key = 'god-notes:formatting-toolbar-visible';
  const reload = async () => {
    await evaluate(owner, `window.uxReloadMarker = true`);
    await cdp.send('Page.reload', {}, owner.sessionId);
    await eventually(() => evaluate(owner, `!window.uxReloadMarker && !!document.querySelector('.ProseMirror[contenteditable="true"]') && !!document.querySelector('[role="toolbar"]')`), 'fresh editor after reload');
  };
  const selectText = async () => {
    await evaluate(owner, `(() => {
      const el = document.querySelector('.ProseMirror'); el.focus();
      const text = el.querySelector('p,h2,pre').firstChild;
      const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, text.textContent.trimEnd().length);
      const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    })()`);
    await new Promise(resolve => setTimeout(resolve, 150));
  };
  const pointerClick = async selector => {
    const { x, y } = await evaluate(owner, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({block:'nearest',inline:'nearest'}); const r = el.getBoundingClientRect(); return {x:r.x+r.width/2, y:r.y+r.height/2} })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, owner.sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, owner.sessionId);
  };
  await selectText();
  await evaluate(owner, `window.uxEditor = document.querySelector('.ProseMirror'); window.uxDesc = uxEditor.pmViewDesc; window.uxSelection = getSelection().toString()`);
  await pointerClick('.document-toolbar-toggle');
  assert.ok(await evaluate(owner, `document.querySelector('[role="toolbar"]').hidden && getSelection().toString() === uxSelection && uxEditor === document.querySelector('.ProseMirror') && uxDesc === uxEditor.pmViewDesc`));
  await type(editor, 'Hidden toolbar remote '); await saved(editor);
  await eventually(() => evaluate(owner, `uxEditor.textContent.includes('Hidden toolbar remote')`), 'remote edit while toolbar collapsed');
  await pointerClick('.document-toolbar-toggle');
  assert.ok(await evaluate(owner, `!document.querySelector('[role="toolbar"]').hidden && uxEditor === document.querySelector('.ProseMirror') && uxDesc === uxEditor.pmViewDesc`));
  await selectText(); await evaluate(owner, `window.uxSelection = getSelection().toString()`);
  await pointerClick('.document-toolbar-toggle'); await pointerClick('.document-toolbar-toggle');
  assert.ok(await evaluate(owner, `getSelection().toString() === uxSelection`));
  await pointerClick('[aria-label="Bold"]'); await saved(owner);
  assert.ok(await evaluate(owner, `!!uxEditor.querySelector('strong') && document.querySelector('[aria-label="Bold"]').getAttribute('aria-pressed') === 'true'`), JSON.stringify(await evaluate(owner, `({ html: uxEditor.innerHTML, selected: getSelection().toString(), button: document.querySelector('[aria-label="Bold"]').outerHTML, scroll: document.querySelector('[role="toolbar"]').scrollLeft })`)));
  check(true, 'Pointer collapse/expand preserves editor identity, selection, formatting and live collaboration');

  await click(owner, 'Hide formatting toolbar');
  assert.equal(await evaluate(owner, `localStorage.getItem('${key}')`), 'false');
  await reload();
  await eventually(() => evaluate(owner, `document.querySelector('.ProseMirror[contenteditable="true"]') && document.querySelector('[role="toolbar"]')?.hidden`), 'collapsed preference survives refresh');
  await click(owner, 'Show formatting toolbar');
  assert.equal(await evaluate(owner, `localStorage.getItem('${key}')`), 'true');
  await reload();
  await eventually(() => evaluate(owner, `document.querySelector('.ProseMirror[contenteditable="true"]') && document.querySelector('[role="toolbar"]')?.hidden === false`), 'expanded preference survives refresh');
  assert.ok(await evaluate(viewer, `!document.querySelector('.document-toolbar-toggle')`));
  check(true, 'Toolbar visibility persists locally in both states; viewers have no formatting controls');

  const keypress = async key => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key }, owner.sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key }, owner.sessionId);
  };
  await evaluate(owner, `document.querySelector('[aria-label="Bold"]').focus()`);
  await keypress('End');
  assert.equal(await evaluate(owner, `document.activeElement.getAttribute('aria-label')`), 'Lift');
  assert.ok(await evaluate(owner, `document.querySelector('[role="toolbar"]').scrollLeft > 0`));
  await keypress('Home'); await keypress('ArrowRight');
  assert.equal(await evaluate(owner, `document.activeElement.getAttribute('aria-label')`), 'Italic');
  assert.equal(await evaluate(owner, `document.querySelectorAll('[role="toolbar"] button[tabindex="0"]').length`), 1);
  await evaluate(owner, `document.querySelector('.document-toolbar-toggle').focus()`);
  await keypress(' ');
  assert.ok(await evaluate(owner, `document.querySelector('[role="toolbar"]').hidden && document.activeElement.classList.contains('document-toolbar-toggle')`));
  await keypress(' ');
  assert.ok(await evaluate(owner, `!document.querySelector('[role="toolbar"]').hidden`));
  check(true, 'Keyboard arrows/Home/End reach overflowed commands; Space toggles with focus retained');

  const paragraph = { type: 'paragraph', content: [{ type: 'text', text: 'Format this text' }] };
  for (const [label, selector, initial] of [
    ['Bold', 'strong'], ['Italic', 'em'], ['Strike', 's'], ['Underline', 'u'],
    ['Code', 'code'], ['Code block', 'pre'], ['Paragraph', 'p', { type: 'heading', attrs: { level: 2 }, content: paragraph.content }],
    ['Heading', 'h2'], ['Quote', 'blockquote'], ['Bullets', 'ul'], ['Numbered', 'ol'],
    ['Lift', 'p', { type: 'blockquote', content: [paragraph] }],
  ]) {
    const doc = await createDoc(owner, `Toolbar ${label}`, { type: 'doc', content: [initial || paragraph] });
    await openDoc(owner, doc.id); await selectText();
    await evaluate(owner, `document.querySelector('button[aria-label=${JSON.stringify(label)}]').scrollIntoView({block:'nearest',inline:'nearest'})`);
    await pointerClick(`[role="toolbar"] button[aria-label="${label}"]`); await saved(owner);
    assert.ok(await evaluate(owner, `!!document.querySelector('.ProseMirror ${selector}')`), label);
    if (label === 'Lift') assert.ok(await evaluate(owner, `!document.querySelector('.ProseMirror blockquote')`));
    if (label !== 'Lift') assert.equal(await evaluate(owner, `document.querySelector('[role="toolbar"] button[aria-label=${JSON.stringify(label)}]').getAttribute('aria-pressed')`), 'true', label);
    await openDoc(owner, doc.id);
    assert.ok(await evaluate(owner, `!!document.querySelector('.ProseMirror ${selector}')`), `${label} persists`);
  }
  check(true, 'All twelve existing formatting commands work with icons and persist across reload');

  const long = await createDoc(owner, 'Sticky toolbar', { type: 'doc', content: Array.from({ length: 60 }, () => paragraph) });
  await openDoc(owner, long.id);
  for (const width of [320, 390, 1440]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 768 }, owner.sessionId);
    await evaluate(owner, `window.scrollTo(0, 600)`);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.ok(await evaluate(owner, `Math.abs(document.querySelector('.document-toolbar-dock').getBoundingClientRect().top - document.querySelector('.app-topbar').getBoundingClientRect().bottom) < 2`), `sticky at ${width}px`);
    assert.ok(await evaluate(owner, `document.documentElement.scrollWidth <= innerWidth`), `no overflow at ${width}px`);
  }
  check(true, 'Toolbar sticks below the app header without page overflow at 320, 390 and 1440 pixels');

  const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
    Storage.prototype.getItem = function(key) { if (key === '${key}') throw new Error('Toolbar storage blocked'); return get.call(this, key) };
    Storage.prototype.setItem = function(key, value) { if (key === '${key}') throw new Error('Toolbar storage blocked'); return set.call(this, key, value) };
  ` }, owner.sessionId);
  await reload();
  await click(owner, 'Hide formatting toolbar'); await click(owner, 'Show formatting toolbar');
  await type(owner, 'Storage unavailable '); await saved(owner);
  await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, owner.sessionId);
  check(true, 'Unavailable toolbar preference storage does not prevent toggling, editing or persistence');
}
