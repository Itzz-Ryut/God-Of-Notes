const drafts = new Map()
export function validTitleMetadata(value) {
  return typeof value?.title === 'string' && /^\d+:\d+$/.test(value?.titleVersion)
}
export function newerTitleMetadata(next, previous) {
  if (!validTitleMetadata(next)) return false
  if (!validTitleMetadata(previous)) return true
  const [nt, no] = next.titleVersion.split(':').map(BigInt)
  const [pt, po] = previous.titleVersion.split(':').map(BigInt)
  return nt > pt || (nt === pt && no > po)
}

// The row is authoritative; this controller owns only the local draft and its
// last observed metadata. It never reads, sends, or replaces editor content.
export class TitleAutosave {
  constructor({ document, userId, update, read, storage, debounce = 800 }) {
    Object.assign(this, { documentId: document.id, update, read, storage, debounce })
    this.key = `title-draft:${userId}:${document.id}`
    this.server = { documentId: document.id, title: document.title, titleVersion: document.titleVersion }
    this.draft = document.title
    this.allowed = false
    this.listeners = new Set()
    this.problem = null
    try { this.recovered = JSON.parse(storage?.getItem(this.key) ?? 'null') ?? drafts.get(this.key) }
    catch { this.recovered = drafts.get(this.key) }
    if (this.recovered && typeof this.recovered.draft === 'string') {
      this.draft = this.recovered.draft
      this.uncertain = this.recovered.attempt
      if (this.draft !== this.server.title || this.uncertain) {
        this.problem = this.recovered.problem === 'conflict' || (this.recovered.baseTitle !== this.server.title && this.uncertain?.title !== this.server.title && this.draft.trim() !== this.server.title) ? 'conflict' : 'recovery'
        this.message = this.problem === 'conflict' ? 'Another collaborator changed the title. Your title is retained.' : 'An unsaved title draft was retained. Check the server before saving.'
      }
    }
    this.publish(false)
  }
  subscribe = listener => { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  getSnapshot = () => this.state
  publish(persist = true) {
    const dirty = this.draft !== this.server.title
    const busy = !!this.running || !!this.checking
    const unresolved = dirty || busy || !!this.uncertain || !!this.problem
    const status = this.checking ? 'checking' : this.running ? 'saving' : this.problem ?? (dirty ? 'pending' : 'saved')
    this.state = { draft: this.draft, server: this.server, dirty, busy, unresolved, status, message: this.message ?? '', allowed: this.allowed, denied: !!this.denied }
    if (this.closed) return
    if (!persist) return
    if (unresolved) {
      const draft = { draft: this.draft, baseTitle: this.recovered?.baseTitle ?? this.server.title, attempt: this.uncertain ?? this.attempt, problem: this.problem }
      drafts.set(this.key, draft)
      try { this.storage?.setItem(this.key, JSON.stringify(draft)) } catch { /* tab memory and unload guard remain */ }
    } else {
      drafts.delete(this.key)
      try { this.storage?.removeItem(this.key) } catch { /* no automatic replay */ }
    }
    if (!this.closed) this.listeners.forEach(listener => listener())
  }
  cancel() { clearTimeout(this.timer); this.timer = null }
  schedule() {
    this.cancel()
    if (!this.closed && this.allowed && !this.problem && this.draft !== this.server.title) {
      this.timer = setTimeout(() => { this.timer = null; void this.flush() }, this.debounce)
    }
  }
  setAllowed(allowed) {
    if (this.allowed === allowed) return
    this.allowed = allowed
    if (!allowed) this.cancel()
    this.publish(); this.schedule()
  }
  edit(value) {
    this.draft = value
    if (this.problem === 'validation') { this.problem = null; this.message = '' }
    this.publish(); this.schedule()
  }
  receive(metadata) {
    if (this.closed || metadata?.documentId !== this.documentId || !newerTitleMetadata(metadata, this.server)) return false
    const previous = this.server.title
    const dirty = this.draft !== previous
    this.server = { documentId: this.documentId, title: metadata.title, titleVersion: metadata.titleVersion }
    if (!dirty && !this.attempt && !this.uncertain && !this.problem) this.draft = metadata.title
    else if (metadata.title !== previous && metadata.title !== this.attempt?.title && metadata.title !== this.uncertain?.title && metadata.title !== this.draft.trim()) {
      this.problem = 'conflict'
      this.message = 'Another collaborator changed the title. Your title is retained.'
      this.cancel()
    }
    this.publish(); this.schedule()
    return true
  }
  async flush() {
    this.cancel()
    if (this.running) { await this.running; return this.closed ? false : this.flush() }
    if (this.closed || this.checking || this.problem || this.uncertain) return false
    if (this.draft === this.server.title) return true
    if (!this.allowed) return false
    const title = this.draft.trim()
    if (!title || title.length > 255) {
      this.problem = 'validation'; this.message = title ? 'Title must be 255 characters or fewer.' : 'Title is required.'
      this.publish(); return false
    }
    if (title === this.server.title) { this.draft = title; this.publish(); return true }
    const sent = { raw: this.draft, title, expectedTitle: this.server.title }
    this.attempt = sent
    this.running = this.save(sent).finally(() => { this.running = null; this.attempt = null; this.publish() })
    this.publish()
    await this.running
    if (this.closed) return false
    if (!this.problem && !this.uncertain && this.draft !== this.server.title) return this.flush()
    return !this.state.unresolved
  }
  async save(sent) {
    try {
      const result = await this.update({ title: sent.title, expectedTitle: sent.expectedTitle, titleOnly: true })
      const metadata = { ...result?.document, documentId: this.documentId }
      if (!validTitleMetadata(metadata)) throw new Error('Missing title confirmation')
      this.receive(metadata)
      if (this.server.title === sent.title && this.draft === sent.raw) this.draft = this.server.title
      if (this.server.title !== sent.title) {
        this.problem = 'conflict'; this.message = 'Another collaborator changed the title. Your title is retained.'
      }
    } catch (error) {
      if (this.closed) return
      if (error?.code === 'TITLE_CONFLICT') {
        this.receive(error.details)
        this.problem = 'conflict'; this.message = 'Another collaborator changed the title. Your title is retained.'
      } else if ([400, 401, 403, 404].includes(error?.status)) {
        this.problem = error.status === 400 ? 'validation' : 'error'
        this.denied = error.status !== 400
        this.allowed = this.allowed && !this.denied
        this.message = error.status === 400 ? (error.details?.title ?? 'The title was rejected. Check it and try again.')
          : 'Title saving is unavailable. Recheck your access; your title is retained.'
      } else {
        // A timeout/5xx may have committed. Read before any further PATCH.
        this.uncertain = sent; this.problem = 'uncertain'
        await this.reconcile(false)
      }
    }
  }
  async reconcile(retry, overwrite = false) {
    if (this.checking) return this.checking
    const previous = this.uncertain?.expectedTitle ?? this.recovered?.baseTitle ?? this.server.title
    this.checking = (async () => {
      try {
        const response = await this.read()
        const metadata = { ...response?.document, documentId: this.documentId }
        if (!validTitleMetadata(metadata)) throw new Error('Missing title metadata')
        this.receive(metadata)
        if (this.uncertain && this.server.title === this.uncertain.title) {
          if (this.draft === this.uncertain.raw) this.draft = this.server.title
          this.uncertain = null; this.problem = null; this.message = ''; this.recovered = null
        } else if (!overwrite && this.server.title !== previous) {
          this.problem = 'conflict'; this.message = 'Another collaborator changed the title. Your title is retained.'
        } else if (retry || overwrite) {
          this.uncertain = null; this.problem = null; this.message = ''; this.recovered = null
        } else {
          this.problem = 'uncertain'; this.message = 'Title save could not be confirmed. Retry checks the server before saving.'
        }
      } catch (error) {
        if ([401, 403, 404].includes(error?.status)) { this.denied = true; this.allowed = false }
        this.problem = 'uncertain'; this.message = 'Could not check the saved title. Your title is retained; retry when connected.'
      }
    })().finally(() => { this.checking = null; this.publish() })
    this.publish()
    return this.checking
  }
  async retry(overwrite = false) {
    if (this.running) await this.running
    if (this.closed || !this.allowed || this.denied) return false
    await this.reconcile(true, overwrite)
    return this.flush()
  }
  useServer() {
    if (this.state.busy) return
    this.cancel(); this.draft = this.server.title; this.problem = null; this.uncertain = null; this.recovered = null; this.message = ''; this.publish()
  }
  stop() {
    this.cancel()
    if (this.attempt) this.uncertain = this.attempt
    this.publish(); this.closed = true; this.listeners.clear()
  }
  start() { this.closed = false; this.publish(); this.schedule() }
}
