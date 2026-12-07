import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { prosemirrorJSONToYXmlFragment } from 'y-prosemirror'
import { CollaborationSession, decodeUpdate } from './session.js'
import { editorSchema, strictContent } from '../../features/documents/prosemirrorSchema.js'
import { api } from '../api/client.js'
import { documentsApi } from '../../features/documents/documents.api.js'
import { coordinatesPosition, positionCoordinates } from './presence.js'

class Socket {
  connected = true
  listeners = new Map()
  sent = []
  on(event, fn) { this.listeners.set(event, fn) }
  off(event) { this.listeners.delete(event) }
  emit(event, payload) { this.sent.push({ event, ...payload }) }
  receive(event, payload) { this.listeners.get(event)?.(payload) }
  connect() { this.connected = true; this.receive('connect') }
  disconnect() { this.connected = false }
}
const content = text => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
let sessions, docs
beforeEach(() => { sessions = []; docs = []; vi.useFakeTimers() })
afterEach(() => { sessions.forEach(s => s.stop()); docs.forEach(d => d.destroy()); vi.useRealTimers() })
function authoritative(text = 'original', epoch = 'one') {
  const doc = new Y.Doc(); docs.push(doc)
  prosemirrorJSONToYXmlFragment(editorSchema, content(text), doc.getXmlFragment('prosemirror'))
  return { documentId: 'doc', protocolVersion: 2, epoch, crdt: Y.encodeStateAsUpdate(doc) }
}
function setup(overrides = {}) {
  const socket = new Socket(), updates = []
  const session = new CollaborationSession({ socket, documentId: 'doc', userId: crypto.randomUUID(), onChange: s => updates.push(s), ...overrides })
  sessions.push(session)
  socket.receive('document:joined', { documentId: 'doc', capability: 'EDIT' })
  socket.receive('document:synced', authoritative())
  return { socket, session, updates }
}
function type(session, text = 'new ') { session.state.ydoc.getXmlFragment('prosemirror').get(0).get(0).insert(0, text) }
function writes(socket) { return socket.sent.filter(x => x.event === 'document:update') }
function ack(socket, entry, overrides = {}) { socket.receive('document:update:accepted', { ...entry, committed: true, ...overrides }) }

describe('ordered title metadata is independent of Yjs', () => {
  it('ignores stale, duplicate and other-document metadata without replacing the binding', () => {
    const { socket, session } = setup(), ydoc = session.state.ydoc
    socket.receive('document:title', { documentId: 'doc', title: 'New', titleVersion: '9007199254740993:2' })
    socket.receive('document:title', { documentId: 'doc', title: 'Old', titleVersion: '9007199254740992:3' })
    socket.receive('document:title', { documentId: 'other', title: 'Wrong', titleVersion: '9007199254740994:1' })
    socket.receive('document:title', { documentId: 'doc', title: 'Duplicate', titleVersion: '9007199254740993:2' })
    expect(session.state.titleMetadata.title).toBe('New'); expect(session.state.ydoc).toBe(ydoc)
    expect(session.state.phase).toBe('saved'); expect(writes(socket)).toHaveLength(0)
  })
  it('accepts refreshed title metadata on a same-epoch synchronization without recreating Y.Doc', () => {
    const { socket, session } = setup(), ydoc = session.state.ydoc
    socket.receive('document:synced', { ...authoritative(), titleMetadata: { documentId: 'doc', title: 'Fresh', titleVersion: '3:1' } })
    expect(session.state.titleMetadata.title).toBe('Fresh'); expect(session.state.ydoc).toBe(ydoc)
  })
})

describe('protocol V2 persistence outcomes', () => {
  it('retains an update until its matching committed acknowledgement', () => {
    const { socket, session } = setup(); type(session)
    expect(session.state.phase).toBe('unsaved'); expect(session.pending).toHaveLength(1)
    ack(socket, writes(socket)[0])
    expect(session.pending).toHaveLength(0); expect(session.state.phase).toBe('saved'); expect(session.state.outcome).toBe('committed')
  })
  it('serializes dependent updates and releases the next only after commit', () => {
    const { socket, session } = setup(); type(session, 'first '); type(session, 'second ')
    expect(writes(socket)).toHaveLength(1)
    ack(socket, writes(socket)[0]); expect(writes(socket)).toHaveLength(2)
    ack(socket, writes(socket)[1]); expect(session.pending).toHaveLength(0)
  })
  it('failed persistence pauses descendants and retries exactly the predecessor', () => {
    const { socket, session } = setup(); type(session); type(session, 'dependent ')
    const first = writes(socket)[0]
    socket.receive('document:resync-required', { documentId: 'doc', updateId: first.updateId, code: 'PERSISTENCE_FAILED', committed: false })
    expect(session.state.outcome).toBe('retryable'); expect(writes(socket)).toHaveLength(1)
    session.retry(); expect(writes(socket)[1].updateId).toBe(first.updateId); expect(writes(socket)[1].update).toEqual(first.update)
    ack(socket, first); expect(writes(socket)).toHaveLength(3)
  })
  it('bounds explicit retries and preserves content when exhausted', () => {
    const { socket, session } = setup(); type(session)
    const failure = { documentId: 'doc', updateId: writes(socket)[0].updateId, code: 'PERSISTENCE_FAILED', committed: false }
    socket.receive('document:resync-required', failure); session.retry()
    socket.receive('document:resync-required', failure); session.retry()
    expect(writes(socket)).toHaveLength(2); expect(session.state.phase).toBe('recovery-required'); expect(session.state.recovery.content).toEqual(content('new original'))
  })
  it('committed publication failure is committed and requests authoritative state', () => {
    const { socket, session } = setup(); type(session)
    socket.receive('document:resync-required', { documentId: 'doc', updateId: writes(socket)[0].updateId, code: 'PUBLICATION_FAILED', committed: true })
    expect(session.state.outcome).toBe('committed'); expect(session.pending).toHaveLength(0)
    expect(socket.sent.at(-1).event).toBe('document:join')
    socket.receive('document:synced', authoritative('new original', 'two'))
    expect(session.state.phase).toBe('saved'); expect(session.state.recovery).toBeNull()
  })
  it('keeps dependent draft after a committed predecessor publication failure', () => {
    const { socket, session } = setup(); type(session); type(session, 'dependent ')
    socket.receive('document:resync-required', { documentId: 'doc', updateId: writes(socket)[0].updateId, committed: true })
    socket.receive('document:synced', authoritative('new original', 'two'))
    expect(session.state.phase).toBe('recovery-required'); expect(session.state.recovery.content).toEqual(content('dependent new original'))
    expect(writes(socket)).toHaveLength(1)
  })
  it('ignores duplicate, stale epoch and cross-document acknowledgements', () => {
    const { socket, session } = setup(); type(session); const first = writes(socket)[0]
    ack(socket, first, { epoch: 'old' }); ack(socket, first, { documentId: 'other' }); ack(socket, first, { committed: false })
    expect(session.pending).toHaveLength(1)
    ack(socket, first); type(session, 'next '); ack(socket, first)
    expect(session.pending).toHaveLength(1)
  })
  it('acknowledgement timeout is uncertain, retains draft and never auto-replays', () => {
    const { socket, session } = setup(); type(session); vi.advanceTimersByTime(12001)
    expect(session.state.outcome).toBe('uncertain'); expect(session.state.recovery).toBeTruthy(); expect(writes(socket)).toHaveLength(1)
  })
  it('handles missing dependencies by preserving a draft and rejoining', () => {
    const { socket, session } = setup(); type(session)
    socket.receive('document:resync-required', { documentId: 'doc', code: 'MISSING_DEPENDENCIES', committed: false })
    expect(session.state.recovery).toBeTruthy(); expect(socket.sent.at(-1).event).toBe('document:join')
  })
})

describe('reset, switching and recovery', () => {
  it('reconnect reset replaces Yjs identities and never sends old-epoch updates', () => {
    const { socket, session } = setup(); const old = session.state.ydoc; type(session)
    socket.connected = false; socket.receive('disconnect'); socket.connect()
    socket.receive('document:synced', authoritative('server', 'two'))
    expect(session.state.ydoc).not.toBe(old); expect(session.snapshot()).toEqual(content('server'))
    expect(session.state.recovery.content).toEqual(content('new original')); expect(writes(socket)).toHaveLength(1)
  })
  it('permission revocation stops editing and retains the unsaved draft', () => {
    const { socket, session } = setup(); type(session)
    socket.receive('collaboration:error', { code: 'FORBIDDEN' })
    expect(session.state.capability).toBeNull(); expect(session.state.phase).toBe('recovery-required'); expect(session.state.recovery).toBeTruthy()
  })
  it('viewer cannot submit writes even with a local Yjs mutation', () => {
    const { socket, session } = setup(); socket.receive('document:joined', { documentId: 'doc', capability: 'VIEW' }); type(session)
    expect(writes(socket)).toHaveLength(0)
  })
  it('document switching detaches listeners and retains the previous draft', () => {
    const storage = { setItem: vi.fn(), getItem: () => null }
    const { socket, session } = setup({ storage }); type(session); session.stop()
    expect(socket.listeners.size).toBe(0); expect(socket.connected).toBe(false); expect(storage.setItem).toHaveBeenCalled()
    expect(socket.sent.at(-1)).toMatchObject({ event: 'document:leave', documentId: 'doc' })
  })
  it('loads a recoverable draft without merging it into the server document', () => {
    const storage = { getItem: () => JSON.stringify({ content: content('recovered') }) }
    const { session } = setup({ storage })
    expect(session.snapshot()).toEqual(content('original')); expect(session.state.recovery.content).toEqual(content('recovered'))
    session.discardRecovery(); expect(session.state.phase).toBe('saved')
  })
  it('survives unavailable browser storage and keeps an in-memory draft', () => {
    const { session } = setup({ storage: { getItem: () => null, setItem: () => { throw new Error('quota') } } })
    type(session); session.fail('retain'); expect(session.state.recovery.content).toEqual(content('new original'))
  })
  it('rejects malformed authoritative state without discarding the existing draft', () => {
    const { socket, session } = setup(); type(session)
    socket.receive('document:synced', { documentId: 'doc', protocolVersion: 2, epoch: 'two', crdt: 'broken' })
    expect(session.state.phase).toBe('recovery-required'); expect(session.state.recovery).toBeTruthy()
  })
  it('bounds repeated resynchronization events', () => {
    const { socket, session } = setup()
    for (let i = 0; i < 5; i++) socket.receive('document:resync-required', { documentId: 'doc' })
    expect(socket.sent.filter(x => x.event === 'document:join')).toHaveLength(3)
    expect(session.state.phase).toBe('recovery-required')
  })
  it('tracks server presence, cursors, selections and departures without trusting local identity', () => {
    const { socket, session } = setup()
    socket.receive('presence:sync', { documentId: 'doc', participants: [{ userId: 'peer', username: 'Peer' }] })
    socket.receive('cursor:updated', { documentId: 'doc', userId: 'peer', identityColor: '#abcdef', cursorPosition: { blockIndex: 0, textOffset: 2 } })
    expect(session.state.participants[0].identityColor).toBe('#abcdef')
    socket.receive('presence:left', { documentId: 'doc', userId: 'peer' }); expect(session.state.participants).toHaveLength(0)
  })
})

describe('lossless content and browser binary compatibility', () => {
  it('preserves lists, marks, attributes, hard breaks, images and nested blocks', () => {
    const rich = { type: 'doc', content: [{ type: 'orderedList', attrs: { order: 3 }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'bold', marks: [{ type: 'bold' }, { type: 'underline' }] }, { type: 'hardBreak' }, { type: 'image', attrs: { src: '/image.png', alt: 'image', title: 'title' } }] }] }] }] }
    const json = strictContent(rich), doc = new Y.Doc(); docs.push(doc)
    prosemirrorJSONToYXmlFragment(editorSchema, json, doc.getXmlFragment('prosemirror'))
    const { socket, session } = setup(); socket.receive('document:synced', { documentId: 'doc', protocolVersion: 2, epoch: 'rich', crdt: Y.encodeStateAsUpdate(doc) })
    expect(session.snapshot()).toEqual(json)
  })
  it('converts supported legacy flat blocks without dropping their text', () => {
    expect(strictContent({ version: 1, blocks: [{ type: 'paragraph', text: 'legacy\ntext' }] })).toEqual(content('legacy\ntext'))
  })
  it.each([{ type: 'doc', content: [{ type: 'unknown' }] }, { version: 1, blocks: [{ type: 'heading', text: 'unknown level' }] }, { type: 'doc', content: [{ type: 'paragraph', secret: 'metadata' }] }, { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi', marks: [{ type: 'unknown' }] }] }] }])('fails closed on unsupported content: %j', raw => { expect(() => strictContent(raw)).toThrow() })
  it('decodes base64 and binary without a Node Buffer global', () => { expect(decodeUpdate('AQID')).toEqual(new Uint8Array([1, 2, 3])); expect(decodeUpdate(new Uint8Array([1]))).toEqual(new Uint8Array([1])) })
  it('maps bounded legacy cursor coordinates through ProseMirror positions', () => {
    const doc = editorSchema.nodeFromJSON(content('hello'))
    expect(positionCoordinates(doc, 3)).toEqual({ blockIndex: 0, textOffset: 2 })
    expect(coordinatesPosition(doc, 0, 2)).toBe(3); expect(coordinatesPosition(doc, 9, 0)).toBeNull()
  })
})


describe('editor integration boundaries', () => {
  it('forwards title-only saves without sending a stale content snapshot', async () => {
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ document: { title: 'new' } })
    await documentsApi.updateDocument('doc', { title: 'new', expectedTitle: 'old', titleOnly: true, content: content('stale') })
    expect(patch).toHaveBeenCalledExactlyOnceWith('/documents/doc', { title: 'new', expectedTitle: 'old', titleOnly: true })
    patch.mockRestore()
  })
  it('ignores duplicate synchronization without discarding pending updates or replacing bindings', () => {
    const { socket, session } = setup(), doc = session.state.ydoc
    type(session)
    socket.receive('document:synced', authoritative('original', 'one'))
    expect(session.state.ydoc).toBe(doc); expect(session.pending).toHaveLength(1)
    expect(session.state.recovery).toBeNull()
  })
  it('resolves a retained draft only explicitly and submits recovery as a new-epoch edit', () => {
    const { socket, session } = setup({ storage: { getItem: () => JSON.stringify({ content: content('recovered') }) } })
    expect(writes(socket)).toHaveLength(0)
    session.discardRecovery(); type(session, 'recovered ')
    expect(writes(socket)[0].epoch).toBe('one'); expect(session.state.phase).toBe('unsaved')
  })
  it('clears the stored draft only after all updates are committed', () => {
    const storage = { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() }
    const { socket, session } = setup({ storage }); type(session); type(session, 'dependent ')
    ack(socket, writes(socket)[0]); expect(storage.removeItem).not.toHaveBeenCalled()
    ack(socket, writes(socket)[1]); expect(storage.removeItem).toHaveBeenCalledOnce()
  })
  it('throttles cursor emissions and never publishes a client identity', () => {
    const { socket, session } = setup()
    session.cursor({ cursorPosition: { blockIndex: 0, textOffset: 1 }, selectionRange: null })
    session.cursor({ cursorPosition: { blockIndex: 0, textOffset: 2 }, selectionRange: null })
    vi.advanceTimersByTime(101)
    const cursors = socket.sent.filter(e => e.event === 'cursor:update')
    expect(cursors).toHaveLength(1); expect(cursors[0].cursorPosition.textOffset).toBe(2)
    expect(cursors[0]).not.toHaveProperty('userId')
  })
  it('never buffers socket writes while disconnected and retains late local changes', () => {
    const { socket, session } = setup(); socket.connected = false
    type(session); expect(writes(socket)).toHaveLength(0)
    socket.receive('disconnect'); expect(session.state.recovery.content).toEqual(content('new original'))
  })
  it('retains oversized edits for explicit export instead of reporting success', () => {
    const { socket, session } = setup(); type(session, 'x'.repeat(300000))
    expect(writes(socket)).toHaveLength(0); expect(session.state.phase).toBe('recovery-required')
    expect(session.state.recovery.content.content[0].content[0].text.length).toBeGreaterThan(300000)
  })
})


it('discarding a draft while disconnected never reports a saved server state', () => {
  const { socket, session } = setup({ storage: { getItem: () => JSON.stringify({ content: content('retained') }) } })
  socket.connected = false; session.discardRecovery()
  expect(session.state.recovery).toBeNull(); expect(session.state.phase).toBe('recovery-required')
})
it('releases an obsolete Yjs document after its editor binding has been destroyed', () => {
  const { socket, session } = setup(), old = session.state.ydoc, destroyed = vi.fn()
  old.on('destroy', destroyed)
  socket.receive('document:synced', authoritative('reset', 'two'))
  expect(destroyed).not.toHaveBeenCalled()
  session.releaseDocument(old)
  expect(destroyed).toHaveBeenCalledOnce(); expect(session.retired).toHaveLength(0)
})
