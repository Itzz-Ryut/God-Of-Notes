import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Uses the existing real-app, identity-checked local database/Chrome runner.
export async function runEditorUx({ owner, editor, viewer, users, cdp, root, createDoc, grant, openDoc, type, saved, evaluate, eventually, fill, click, goto, check }) {
  const stage = process.env.EDITOR_UX_STAGE || 'before';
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
  const shots = path.join(root, 'docs/screenshots/editor-refinement');
  await mkdir(shots, { recursive: true });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }, owner.sessionId);
  for (const [size, width, height] of [['desktop', 1440, 1000], ['mobile', 390, 844]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: size === 'mobile' }, owner.sessionId);
    await new Promise(resolve => setTimeout(resolve, 200));
    if (stage !== 'before') assert.ok(await evaluate(owner, 'document.documentElement.scrollWidth <= innerWidth'), `${size} has no page overflow`);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, owner.sessionId);
    await writeFile(path.join(shots, `${stage}-${size}.png`), Buffer.from(data, 'base64'));
  }
  if (stage !== 'before') {
    assert.ok(await evaluate(owner, `!!document.querySelector('nav[aria-label="Document breadcrumb"] a[href="/documents"]') && !document.querySelector('.document-title-label')`));
    assert.ok(await evaluate(owner, `document.querySelector('#document-title').getAttribute('aria-label') === 'Document title'`));
    assert.ok(await evaluate(owner, `document.querySelectorAll('.document-collaborator').length === 3`));
    check(true, 'Compact header has breadcrumbs, an accessible editable title and identity-color collaborator avatars');
  }
  await fill(owner, '#document-title', 'Quarterly planning notes — reviewed');
  await click(owner, 'Save'); await saved(owner);
  await openDoc(owner, doc.id);
  assert.equal(await evaluate(owner, `document.querySelector('#document-title').value`), 'Quarterly planning notes — reviewed');
  check(true, 'Existing manual title Save persists across reload');
  assert.ok(await evaluate(viewer, `document.querySelector('#document-title').readOnly && !document.querySelector('[aria-label="Formatting"]')`));
  assert.ok(await evaluate(owner, `!!document.querySelector('[aria-label="Personal document actions"]') && !!document.querySelector('[aria-label="Share document"]')`));
  await type(editor, 'Shared '); await saved(editor);
  await eventually(() => evaluate(owner, `document.querySelector('.ProseMirror').textContent.includes('Shared ')`), 'remote edit reaches owner');
  check(true, 'Viewer restrictions, lifecycle/share actions and real collaborative updates remain functional');
}
