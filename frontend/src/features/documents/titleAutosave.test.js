import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TitleAutosave, newerTitleMetadata } from './titleAutosave.js'
import { ApiError } from '../../lib/api/errors.js'

let serial = 0
const controllers = []
const meta = (title, version = '2:1', id) => ({ documentId: id, title, titleVersion: version })
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
function setup(overrides = {}) {
  const id = overrides.id ?? `title-test-${++serial}`
  const update = vi.fn(async ({ title }) => ({ document: meta(title, '100:1', id) }))
  const read = vi.fn(async () => ({ document: meta('A', '3:1', id) }))
  const controller = new TitleAutosave({ document: { id, title: 'A', titleVersion: '1:1' }, userId: 'user', update, read, ...overrides })
  controllers.push(controller)
  controller.start(); controller.setAllowed(true)
  return { controller, update: controller.update, read: controller.read, id }
}
beforeEach(() => vi.useFakeTimers())
afterEach(() => { controllers.forEach(c => c.stop()); controllers.length = 0; vi.useRealTimers() })

describe('automatic title persistence', () => {
  it('debounces rapid input for 800ms and sends only the title and guard', async () => {
    const { controller: c, update } = setup()
    c.edit('B'); await vi.advanceTimersByTimeAsync(500); c.edit('C')
    await vi.advanceTimersByTimeAsync(799); expect(update).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(update).toHaveBeenCalledExactlyOnceWith({ title: 'C', expectedTitle: 'A', titleOnly: true })
    expect(c.state).toMatchObject({ draft: 'C', status: 'saved', unresolved: false })
  })
  it('flushes immediately and normalizes without waiting for debounce', async () => {
    const { controller: c, update } = setup()
    c.edit('  B  '); expect(await c.flush()).toBe(true)
    expect(update.mock.calls[0][0].title).toBe('B'); expect(c.state.draft).toBe('B')
    await vi.advanceTimersByTimeAsync(1000); expect(update).toHaveBeenCalledTimes(1)
  })
  it('normalizes an unchanged title without a network write', async () => {
    const { controller: c, update } = setup()
    c.edit(' A '); await c.flush()
    expect(c.state.draft).toBe('A'); expect(update).not.toHaveBeenCalled()
  })
  it.each(['', '  ', 'a'.repeat(256)])('preserves validation for %j', async value => {
    const { controller: c, update } = setup()
    c.edit(value); expect(await c.flush()).toBe(false)
    expect(c.state.status).toBe('validation'); expect(update).not.toHaveBeenCalled()
    c.edit('Fixed'); await vi.advanceTimersByTimeAsync(800)
    expect(c.state.status).toBe('saved')
  })
  it('serializes requests, coalesces input and never replaces the newest draft with an old response', async () => {
    const first = deferred(), second = deferred()
    const update = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { controller: c, id } = setup({ update })
    c.edit('B'); const flushed = c.flush(); c.edit('C'); c.edit('D')
    await vi.advanceTimersByTimeAsync(800); expect(update).toHaveBeenCalledTimes(1)
    first.resolve({ document: meta('B', '2:1', id) }); await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    expect(c.state.draft).toBe('D')
    await vi.advanceTimersByTimeAsync(0)
    expect(update.mock.calls[1][0]).toEqual({ title: 'D', expectedTitle: 'B', titleOnly: true })
    second.resolve({ document: meta('D', '3:1', id) }); expect(await flushed).toBe(true)
    expect(c.state.draft).toBe('D')
  })
  it('accepts an own committed event before its HTTP response without losing newer input', async () => {
    const pending = deferred()
    const { controller: c, id } = setup({ update: vi.fn().mockReturnValueOnce(pending.promise).mockImplementation(async ({ title }) => ({ document: meta(title, '4:1', id) })) })
    c.edit('B'); const flush = c.flush(); c.edit('C')
    c.receive(meta('B', '2:1', id)); expect(c.state.status).toBe('saving')
    pending.resolve({ document: meta('B', '2:1', id) }); await flush
    expect(c.state).toMatchObject({ draft: 'C', status: 'saved' })
  })
  it('rejects stale metadata and stale HTTP responses while retaining a conflicting draft', async () => {
    const pending = deferred()
    const { controller: c, id } = setup({ update: vi.fn(() => pending.promise) })
    c.edit('B'); const flush = c.flush(); c.edit('C'); c.receive(meta('Remote', '5:1', id))
    c.receive(meta('Old', '3:1', id)); pending.resolve({ document: meta('B', '2:1', id) }); await flush
    expect(c.state).toMatchObject({ draft: 'C', status: 'conflict', server: { title: 'Remote', titleVersion: '5:1' } })
  })
  it('updates a clean title remotely but preserves dirty drafts and stops automatic overwrites', async () => {
    const { controller: c, id, update } = setup()
    c.receive(meta('Remote', '2:1', id)); expect(c.state.draft).toBe('Remote')
    c.edit('Local'); c.receive(meta('Other', '3:1', id)); await vi.advanceTimersByTimeAsync(1600)
    expect(c.state).toMatchObject({ draft: 'Local', status: 'conflict' }); expect(update).not.toHaveBeenCalled()
  })
  it('requires an explicit conflict decision and a fresh read before keeping a local title', async () => {
    const { controller: c, id, update, read } = setup()
    read.mockResolvedValue({ document: meta('Remote', '4:1', id) })
    update.mockImplementation(async ({ title }) => ({ document: meta(title, '5:1', id) }))
    c.edit('Local'); c.receive(meta('Remote', '3:1', id))
    expect(await c.flush()).toBe(false); expect(await c.retry(true)).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledExactlyOnceWith({ title: 'Local', expectedTitle: 'Remote', titleOnly: true })
  })
  it('allows using the current server title without a write', () => {
    const { controller: c, id, update } = setup()
    c.edit('Local'); c.receive(meta('Remote', '3:1', id)); c.useServer()
    expect(c.state).toMatchObject({ draft: 'Remote', status: 'saved', unresolved: false }); expect(update).not.toHaveBeenCalled()
  })
  it('reconciles an uncertain committed request without replaying it', async () => {
    const { controller: c, id, update, read } = setup()
    update.mockRejectedValue(new ApiError(0, 'NETWORK_ERROR', 'Lost response'))
    read.mockResolvedValue({ document: meta('B', '3:1', id) })
    c.edit('B'); expect(await c.flush()).toBe(true)
    expect(read).toHaveBeenCalledTimes(1); expect(update).toHaveBeenCalledTimes(1)
    expect(c.state).toMatchObject({ draft: 'B', status: 'saved' })
  })
  it('keeps unconfirmed changes unresolved and reads again before an explicit retry', async () => {
    const { controller: c, id, update, read } = setup()
    update.mockRejectedValueOnce(new ApiError(503, 'COMMIT_OUTCOME_UNKNOWN', 'Unknown'))
      .mockResolvedValueOnce({ document: meta('B', '5:1', id) })
    c.edit('B'); expect(await c.flush()).toBe(false)
    expect(c.state.status).toBe('uncertain'); expect(update).toHaveBeenCalledTimes(1)
    expect(await c.retry()).toBe(true); expect(read).toHaveBeenCalledTimes(2); expect(update).toHaveBeenCalledTimes(2)
  })
  it('retains uncertainty when authoritative reconciliation fails', async () => {
    const { controller: c, update, read } = setup()
    update.mockRejectedValue(new ApiError(0, 'NETWORK_ERROR', 'offline')); read.mockRejectedValue(new Error('offline'))
    c.edit('B'); await c.flush(); await vi.advanceTimersByTimeAsync(2000)
    expect(c.state).toMatchObject({ draft: 'B', status: 'uncertain', unresolved: true }); expect(update).toHaveBeenCalledTimes(1)
  })
  it('handles a 409 without replacing the draft or retrying automatically', async () => {
    const { controller: c, id, update } = setup()
    update.mockRejectedValue(new ApiError(409, 'TITLE_CONFLICT', 'changed', meta('Remote', '3:1', id)))
    c.edit('B'); await c.flush(); expect(c.state).toMatchObject({ draft: 'B', status: 'conflict' })
    await vi.advanceTimersByTimeAsync(5000); expect(update).toHaveBeenCalledTimes(1)
  })
  it.each([401, 403, 404])('retains the draft and stops writes after %i', async status => {
    const { controller: c, update } = setup()
    update.mockRejectedValue(new ApiError(status, 'DENIED', 'Denied')); c.edit('B'); await c.flush()
    expect(c.state).toMatchObject({ draft: 'B', denied: true, unresolved: true })
    expect(await c.retry()).toBe(false); expect(update).toHaveBeenCalledTimes(1)
  })
  it('pauses while access/lifecycle/reconnection disallows saving', async () => {
    const { controller: c, update } = setup()
    c.edit('B'); c.setAllowed(false); await vi.advanceTimersByTimeAsync(1000); expect(await c.flush()).toBe(false)
    expect(update).not.toHaveBeenCalled(); c.setAllowed(true); await vi.advanceTimersByTimeAsync(800)
    expect(c.state.status).toBe('saved')
  })
  it('retains drafts across refresh without automatically replaying them', async () => {
    const data = new Map(), storage = { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) }
    const { controller: first, id } = setup({ storage }); first.edit('Recover me'); first.stop()
    const { controller: c, update } = setup({ storage, id })
    expect(c.state).toMatchObject({ draft: 'Recover me', status: 'recovery' })
    await vi.advanceTimersByTimeAsync(2000); expect(update).not.toHaveBeenCalled()
    expect(await c.retry()).toBe(true); expect(c.state.draft).toBe('Recover me')
  })
  it('does not let a stopped controller overwrite a newer local recovery draft', async () => {
    const data = new Map(), storage = { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) }
    const pending = deferred(), { controller: first, id } = setup({ storage, update: vi.fn(() => pending.promise) })
    first.edit('B'); const flushing = first.flush(); first.stop()
    const { controller: second } = setup({ storage, id }); second.edit('C')
    pending.resolve({ document: meta('B', '2:1', id) }); await flushing
    expect(JSON.parse(data.get(second.key)).draft).toBe('C')
  })
  it('supports StrictMode effect restart without duplicating writes', async () => {
    const { controller: c, update } = setup(); c.stop(); c.start(); c.edit('B'); await c.flush()
    expect(update).toHaveBeenCalledTimes(1); expect(c.state.status).toBe('saved')
  })
  it('preserves an explicit conflict across repeated refreshes', () => {
    const data = new Map(), storage = { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) }
    const { controller: first, id } = setup({ storage }); first.edit('Local'); first.receive(meta('Remote', '2:1', id)); first.stop()
    const document = { id, title: 'Remote', titleVersion: '3:1' }
    const { controller: second } = setup({ storage, id, document }); expect(second.state.status).toBe('conflict'); second.stop()
    const { controller: third } = setup({ storage, id, document })
    expect(third.state).toMatchObject({ status: 'conflict', draft: 'Local', server: { title: 'Remote' } })
  })
  it('uses full precision transaction/ordinal ordering and rejects malformed versions', () => {
    expect(newerTitleMetadata(meta('B', '9007199254740993:1'), meta('A', '9007199254740992:99'))).toBe(true)
    expect(newerTitleMetadata(meta('B', '12:2'), meta('A', '12:1'))).toBe(true)
    expect(newerTitleMetadata(meta('B', '12:1'), meta('A', '12:2'))).toBe(false)
    expect(newerTitleMetadata(meta('B', 'invalid'), null)).toBe(false)
  })
})
