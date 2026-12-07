import * as Y from 'yjs'
import { yXmlFragmentToProsemirrorJSON } from 'y-prosemirror'
import { strictContent } from '../../features/documents/prosemirrorSchema.js'
import { newerTitleMetadata } from '../../features/documents/titleAutosave.js'

export const REMOTE = Symbol('authoritative realtime update')
const memoryDrafts = new Map()
export const decodeUpdate = (value) => {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (typeof value !== 'string') throw new Error('Invalid binary update')
  return Uint8Array.from(atob(value), c => c.charCodeAt(0))
}

// One outstanding write per socket. Descendants cannot outrun a failed predecessor.
export class CollaborationSession {
  constructor({ socket, documentId, userId, onChange, storage, timeout = 12000 }) {
    Object.assign(this, { socket, documentId, onChange, storage, timeout })
    this.key = `collaboration-draft:${userId}:${documentId}`
    this.pending = []
    this.retired = []
    this.handlers = new Map()
    this.resets = 0
    this.sequence = 0
    this.prefix = globalThis.crypto.randomUUID()
    this.state = { documentId, userId, phase: 'connecting', outcome: null, ydoc: null, epoch: null, capability: null, participants: [], recovery: null, message: '', pendingCount: 0 }
    try { this.state.recovery = JSON.parse(storage?.getItem(this.key) ?? 'null') ?? memoryDrafts.get(this.key) ?? null } catch { this.state.recovery = memoryDrafts.get(this.key) ?? null }
    this.bind('connect', () => { this.change({ phase: 'syncing', participants: [] }); this.join() })
    this.bind('disconnect', () => { this.cancelTimer(); this.capture(true); this.change({ phase: 'reconnecting', outcome: this.pending.length ? 'uncertain' : this.state.outcome, participants: [] }) })
    this.bind('connect_error', () => { this.capture(true); this.change({ phase: 'recovery-required', message: 'Connection or authentication failed. Your recoverable draft is retained.' }) })
    this.bind('document:joined', p => { if (this.matches(p)) this.change({ capability: p.capability }) })
    this.bind('document:synced', p => this.sync(p))
    this.bind('document:title', p => this.receiveTitle(p))
    this.bind('document:update:accepted', p => this.accept(p))
    this.bind('document:resync-required', p => this.resync(p))
    this.bind('collaboration:error', p => {
      this.cancelTimer(); this.capture(true)
      this.change({ phase: 'recovery-required', capability: null, outcome: 'rejected', message: `${p?.code ?? 'REJECTED'}: Editing stopped. Reconnect to recheck access; export any retained draft.` })
    })
    this.bind('presence:sync', p => { if (this.matches(p)) this.change({ participants: p.participants ?? [] }) })
    this.bind('presence:joined', p => { if (this.matches(p)) this.change({ participants: [...this.state.participants.filter(x => x.userId !== p.participant.userId), p.participant] }) })
    this.bind('presence:left', p => { if (this.matches(p)) this.change({ participants: this.state.participants.filter(x => x.userId !== p.userId) }) })
    this.bind('cursor:updated', p => { if (this.matches(p)) this.change({ participants: this.state.participants.map(x => x.userId === p.userId ? { ...x, ...p } : x) }) })
  }
  bind(event, fn) { this.handlers.set(event, fn); this.socket.on(event, fn) }
  receiveTitle(metadata) {
    if (this.matches(metadata) && newerTitleMetadata(metadata, this.state.titleMetadata)) this.change({ titleMetadata: metadata })
  }
  matches(p) { return !this.closed && p?.documentId === this.documentId }
  change(patch) { if (!this.closed) { Object.assign(this.state, patch, { pendingCount: this.pending.length }); this.onChange({ ...this.state }) } }
  start() { this.socket.connect() }
  join() { if (this.socket.connected) { this.awaitingSync = true; this.socket.emit('document:join', { documentId: this.documentId }) } }
  snapshot() { return strictContent(yXmlFragmentToProsemirrorJSON(this.state.ydoc.getXmlFragment('prosemirror'))) }
  store(draft) {
    memoryDrafts.set(this.key, draft)
    try { this.storage?.setItem(this.key, JSON.stringify(draft)) } catch { this.change({ message: 'Browser draft storage is unavailable. Keep this tab open and export the draft.' }) }
  }
  clearDraft() {
    memoryDrafts.delete(this.key)
    try { this.storage?.removeItem(this.key) } catch { /* memory copy remains authoritative for this tab */ }
  }
  capture(recover = false) {
    if (!this.pending.length || !this.state.ydoc) return
    try {
      const draft = { documentId: this.documentId, content: this.snapshot(), epoch: this.state.epoch, outcome: this.state.outcome, savedAt: new Date().toISOString() }
      this.store(draft)
      if (recover) this.state.recovery = draft
    } catch { this.change({ message: 'Could not serialize the draft. Keep this tab open; do not reload.' }) }
  }
  sync(p) {
    if (!this.matches(p)) return
    this.receiveTitle(p.titleMetadata)
    if (!this.awaitingSync && p.epoch === this.state.epoch) return // Duplicate synchronization cannot replace an active binding.
    if (p.protocolVersion !== 2 || typeof p.epoch !== 'string') return this.fail('Unsupported realtime protocol')
    this.cancelTimer()
    this.capture(true)
    const next = new Y.Doc()
    try {
      Y.applyUpdate(next, decodeUpdate(p.crdt), REMOTE)
      if (next.store.pendingStructs || next.store.pendingDs) throw new Error('Incomplete authoritative state')
      strictContent(yXmlFragmentToProsemirrorJSON(next.getXmlFragment('prosemirror')))
    } catch { next.destroy(); return this.fail('Authoritative state is invalid; the previous draft is retained.') }
    if (this.state.ydoc) this.retired.push(this.state.ydoc)
    this.pending = []
    this.awaitingSync = false
    next.on('update', (update, origin) => {
      if (this.closed || next !== this.state.ydoc || origin === REMOTE) return
      this.pending.push({ update: new Uint8Array(update), updateId: `${this.prefix}:${++this.sequence}`, epoch: this.state.epoch, attempts: 0 })
      this.capture()
      if (update.byteLength > 256 * 1024) return this.fail('Edit exceeds the realtime size limit. Export the retained draft.')
      this.change({ phase: this.state.recovery ? 'recovery-required' : 'unsaved', outcome: null })
      this.send()
    })
    this.change({ ydoc: next, epoch: p.epoch, phase: this.state.recovery ? 'recovery-required' : 'saved', message: this.state.recovery ? 'An unsaved or uncertain draft was retained. Compare it with the server document before restoring.' : '' })
  }
  send() {
    const entry = this.pending[0]
    if (!entry || entry.sent || !this.socket.connected || this.state.capability !== 'EDIT' || this.state.phase !== 'unsaved' || entry.epoch !== this.state.epoch) return
    entry.sent = true; entry.attempts++
    this.socket.emit('document:update', { documentId: this.documentId, epoch: entry.epoch, updateId: entry.updateId, update: entry.update })
    this.timer = setTimeout(() => { this.capture(true); this.change({ phase: 'recovery-required', outcome: 'uncertain', message: 'Persistence acknowledgement timed out. Reconnect for authoritative state; your draft is retained.' }) }, this.timeout)
  }
  accept(p) {
    if (!this.matches(p) || p.epoch !== this.state.epoch || p.committed !== true || !this.state.ydoc) return
    try {
      Y.applyUpdate(this.state.ydoc, decodeUpdate(p.update), REMOTE)
      if (this.state.ydoc.store.pendingStructs || this.state.ydoc.store.pendingDs) throw new Error('Missing dependency')
      this.snapshot()
    } catch { this.capture(); this.fail('A remote update requires authoritative resynchronization.'); return }
    const entry = this.pending[0]
    if (entry?.updateId !== p.updateId) return // Remote or duplicate ACK is not our persistence outcome.
    this.cancelTimer(); this.pending.shift()
    if (!this.pending.length && !this.state.recovery) this.clearDraft()
    else if (this.pending.length) this.capture()
    this.change({ phase: this.state.recovery ? 'recovery-required' : this.pending.length ? 'unsaved' : 'saved', outcome: 'committed' })
    this.send()
  }
  resync(p) {
    if (!this.matches(p)) return
    this.cancelTimer()
    const own = this.pending[0]?.updateId === p.updateId
    if (own && p.committed === true) {
      this.pending.shift()
      if (!this.pending.length) { this.clearDraft(); this.state.recovery = null }
    }
    if (own && p.committed === false && ['PERSISTENCE_FAILED', 'TRANSACTION_TIMEOUT'].includes(p.code)) {
      this.capture(); this.change({ phase: 'unsaved', outcome: 'retryable', message: 'Persistence failed; dependent edits are paused. Retry this update or reconnect and recover the draft.' }); return
    }
    this.capture(true)
    this.change({ phase: 'syncing', outcome: p.committed === true ? 'committed' : p.committed === false ? 'rejected' : 'uncertain', message: p.code ?? 'Resynchronization required' })
    if (++this.resets <= 3) this.join()
    else this.fail('Repeated resets stopped automatic recovery. Export your draft and reconnect explicitly.')
  }
  retry() {
    const entry = this.pending[0]
    if (this.state.outcome !== 'retryable') return
    if (!entry || entry.attempts >= 2) return this.fail('Retry limit reached. Reconnect and recover the retained draft.')
    entry.sent = false
    // capture() keeps a backup; retrying the same epoch preserves Yjs identities.
    this.state.recovery = null
    this.change({ phase: 'unsaved', outcome: null, message: '' }); this.send()
  }
  reconnect() {
    this.capture(true); this.resets = 0; this.change({ phase: 'syncing', capability: null, message: '' })
    if (this.socket.connected) this.join(); else this.socket.connect()
  }
  discardRecovery() {
    if (this.pending.length) return this.fail('Reconnect before resolving a draft with pending writes.')
    this.state.recovery = null; this.clearDraft()
    const ready = this.socket.connected && this.state.ydoc && this.state.capability && !this.awaitingSync
    this.change({ phase: ready ? 'saved' : this.awaitingSync ? 'syncing' : 'recovery-required', message: ready ? '' : 'Reconnect to obtain current authorized state.' })
  }
  cursor(coordinates) {
    this.lastCursor = coordinates
    if (this.cursorTimer) return
    this.cursorTimer = setTimeout(() => {
      this.cursorTimer = null
      if (!this.closed && this.socket.connected && ['saved', 'unsaved'].includes(this.state.phase)) this.socket.emit('cursor:update', { documentId: this.documentId, ...this.lastCursor })
    }, 100)
  }
  releaseDocument(doc) {
    const index = this.retired.indexOf(doc)
    if (index >= 0) { this.retired.splice(index, 1); doc.destroy() }
  }
  fail(message) { this.cancelTimer(); this.capture(true); this.change({ phase: 'recovery-required', message }) }
  cancelTimer() { clearTimeout(this.timer); this.timer = null }
  stop() {
    if (this.closed) return
    this.capture(); this.cancelTimer(); clearTimeout(this.cursorTimer)
    this.closed = true
    for (const [event, fn] of this.handlers) this.socket.off(event, fn)
    if (this.socket.connected) this.socket.emit('document:leave', { documentId: this.documentId })
    this.socket.disconnect()
    // React destroys the editor binding before these documents are released.
    queueMicrotask(() => { this.state.ydoc?.destroy(); this.retired.forEach(doc => doc.destroy()) })
  }
}
