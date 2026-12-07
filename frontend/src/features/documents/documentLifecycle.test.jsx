import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { api } from '../../lib/api/client.js'
import { documentsApi } from './documents.api.js'
import { canEditDocument, createLifecycleSubmission, isDocumentOwner, lifecycleCopy, lifecycleError,
  loadDocumentPage, personalLifecycleActions } from './documentLifecycle.js'
import DocumentLifecycleActions, { LifecycleConfirmation } from './DocumentLifecycleActions.jsx'
import DocumentEditor from './DocumentEditor.jsx'

vi.mock('../auth/auth.context.jsx', () => ({ useAuth: () => ({ user: { id: 'me' } }) }))
afterEach(() => vi.restoreAllMocks())

const document = (overrides = {}) => ({
  id: 'doc-1', ownerId: 'me', title: 'A document', documentState: 'ACTIVE',
  content: { version: 1, blocks: [{ type: 'paragraph', text: 'Keep this content' }] },
  access: { permission: 'OWNER', source: 'OWNER' }, ...overrides,
})
const markup = (element) => renderToStaticMarkup(<MemoryRouter>{element}</MemoryRouter>)

describe('existing document lifecycle routes', () => {
  it.each([
    ['trashDocument', 'delete', '/documents/doc-1'],
    ['restoreDocument', 'post', '/documents/doc-1/restore'],
    ['permanentlyRemoveDocument', 'delete', '/documents/doc-1/permanent'],
  ])('%s uses the existing backend route without sending ownership', async (method, verb, path) => {
    const response = { document: document() }
    const request = vi.spyOn(api, verb).mockResolvedValue(response)
    expect(await documentsApi[method]('doc-1')).toBe(response)
    expect(request).toHaveBeenCalledExactlyOnceWith(path)
  })
})

describe('personal ownership and effective permissions', () => {
  it('uses ownerId rather than effective permission or creator for personal actions', () => {
    const ownWorkspaceEditor = document({ documentState: 'OWNER_TRASHED', access: { permission: 'EDITOR', source: 'WORKSPACE' } })
    expect(isDocumentOwner(ownWorkspaceEditor, 'me')).toBe(true)
    expect(personalLifecycleActions(ownWorkspaceEditor, 'me')).toEqual(['restore', 'remove'])
    expect(personalLifecycleActions(document({ ownerId: 'other', createdBy: 'me' }), 'me')).toEqual([])
    expect(personalLifecycleActions(document({ ownerId: null }), 'me')).toEqual([])
    expect(personalLifecycleActions(document(), undefined)).toEqual([])
    expect(personalLifecycleActions(document({ documentState: 'ORPHANED' }), 'me')).toEqual([])
  })

  it.each([
    ['ACTIVE', 'OWNER', true], ['ACTIVE', 'EDITOR', true], ['ACTIVE', 'VIEWER', false],
    ['OWNER_TRASHED', 'EDITOR', true], ['OWNER_TRASHED', 'VIEWER', false], ['ACTIVE', undefined, false],
  ])('%s with effective %s reflects edit permission', (documentState, permission, allowed) => {
    expect(canEditDocument(document({ documentState, access: { permission } }))).toBe(allowed)
  })

  it('shows trash for an active actual owner and no personal actions to another owner’s editor', () => {
    expect(markup(<DocumentLifecycleActions document={document()} userId="me" />)).toContain('Move to trash')
    expect(markup(<DocumentLifecycleActions document={document({ ownerId: 'other' })} userId="me" />)).toBe('')
  })

  it('keeps an owner’s independent workspace editing enabled in trash', () => {
    const html = markup(<DocumentEditor document={document({ documentState: 'OWNER_TRASHED',
      access: { permission: 'EDITOR', source: 'WORKSPACE' } })} />)
    expect(html).toContain('Editing through workspace access')
    expect(html).toContain('aria-label="Formatting"')
    expect(html).toContain('Restore document')
    expect(html).toContain('Permanently remove personal ownership')
    expect(html).not.toContain('Share document')
    expect(html.match(/<input[^>]*id="document-title"[^>]*>/)[0]).not.toMatch(/readonly/i)
  })

  it('makes personal-owner viewing read-only without losing restore/removal actions', () => {
    const html = markup(<DocumentEditor document={document({ documentState: 'OWNER_TRASHED',
      access: { permission: 'VIEWER', source: 'OWNER' } })} />)
    expect(html).toContain('Restore document')
    expect(html).not.toContain('>Save</button>')
    expect(html.match(/<input[^>]*id="document-title"[^>]*>/)[0]).toMatch(/readonly/i)
  })

  it('indicates workspace-managed content without offering personal lifecycle actions', () => {
    const html = markup(<DocumentEditor document={document({ ownerId: null,
      access: { permission: 'EDITOR', source: 'WORKSPACE' } })} />)
    expect(html).toContain('Workspace-managed')
    expect(html).toContain('aria-label="Formatting"')
    expect(html).not.toContain('Move to trash')
    expect(html).not.toContain('Permanently remove personal ownership')
  })
})

describe('confirmation semantics and loading/error presentation', () => {
  it.each(['trash', 'restore', 'remove'])('%s confirms the approved consequences', (action) => {
    const html = markup(<LifecycleConfirmation action={action} title="A document" pending={false}
      onConfirm={() => {}} onCancel={() => {}} onRefresh={() => {}} />)
    expect(html).toContain('role="alertdialog"')
    expect(html).toContain(lifecycleCopy[action].description)
    if (action === 'trash') expect(html).toContain('revokes all direct document grants')
    if (action === 'restore') expect(html).toContain('will not be recreated')
    if (action === 'remove') expect(html).toContain('seven-day retention')
  })

  it('disables cancellation and confirmation while submitting and warns about unsaved edits', () => {
    const html = markup(<LifecycleConfirmation action="trash" title="A document" pending dirty
      onConfirm={() => {}} onCancel={() => {}} onRefresh={() => {}} />)
    expect(html.match(/disabled=""/g)).toHaveLength(2)
    expect(html).toContain('Moving…')
    expect(html).toContain('You have unsaved changes')
    expect(html).toContain('aria-busy="true"')
  })

  it('offers refresh instead of blindly resubmitting after an uncertain error', () => {
    const html = markup(<LifecycleConfirmation action="remove" title="A document" error="Refresh required"
      onConfirm={() => {}} onCancel={() => {}} onRefresh={() => {}} />)
    expect(html).toContain('role="alert"')
    expect(html).toContain('>Refresh</button>')
    expect(html).not.toContain('>Permanently remove personal ownership</button>')
  })

  it.each([
    [{ status: 401 }, 'session expired'], [{ status: 403 }, 'no longer have permission'],
    [{ status: 404 }, 'no longer available'], [{ status: 409 }, 'state has changed'],
    [{ status: 0 }, 'could not be confirmed'],
    [{ status: 503, details: { committed: true, resyncRequired: true } }, 'may have completed'],
  ])('provides safe feedback for %j', (error, message) => {
    expect(lifecycleError(error)).toContain(message)
  })
})

describe('personal trash pagination', () => {
  const other = (index) => document({ id: `other-${index}`, ownerId: 'another-user', documentState: 'OWNER_TRASHED' })
  const own = (index) => document({ id: `own-${index}`, documentState: 'OWNER_TRASHED' })
  const pageList = (rows) => vi.fn(async ({ page, limit }) => ({ documents: rows.slice((page - 1) * limit, page * limit) }))

  it('fills owner-scoped pages across server pages containing only other owners', async () => {
    const rows = [...Array.from({ length: 200 }, (_, index) => other(index)), ...Array.from({ length: 43 }, (_, index) => own(index))]
    const list = pageList(rows)
    const first = await loadDocumentPage({ userId: 'me', state: 'OWNER_TRASHED', page: 1, search: 'title' }, { list })
    expect(first.documents.map((row) => row.id)).toEqual(Array.from({ length: 20 }, (_, index) => `own-${index}`))
    expect(first.hasNext).toBe(true)
    expect(list).toHaveBeenCalledTimes(3)
    expect(list.mock.calls.every(([query]) => query.search === 'title' && query.state === 'OWNER_TRASHED')).toBe(true)
    const second = await loadDocumentPage({ userId: 'me', state: 'OWNER_TRASHED', page: 2 }, { list })
    expect(second.documents.map((row) => row.id)).toEqual(Array.from({ length: 20 }, (_, index) => `own-${index + 20}`))
    expect(second.hasNext).toBe(true)
    const last = await loadDocumentPage({ userId: 'me', state: 'OWNER_TRASHED', page: 3 }, { list })
    expect(last.documents.map((row) => row.id)).toEqual(['own-40', 'own-41', 'own-42'])
    expect(last.hasNext).toBe(false)
  })

  it('does not invent a next page when exactly 20 owned rows occur in full source pages', async () => {
    const rows = [...Array.from({ length: 100 }, (_, index) => other(index)),
      ...Array.from({ length: 20 }, (_, index) => own(index)), ...Array.from({ length: 80 }, (_, index) => other(index + 100))]
    const list = pageList(rows)
    const result = await loadDocumentPage({ userId: 'me', state: 'OWNER_TRASHED', page: 1 }, { list })
    expect(result.documents).toHaveLength(20)
    expect(result.hasNext).toBe(false)
    expect(list).toHaveBeenCalledTimes(3)
  })

  it('excludes other owners, ownerless documents and wrong lifecycle states', async () => {
    const list = pageList([other(1), document({ ownerId: null, documentState: 'OWNER_TRASHED' }), document(), own(1)])
    const result = await loadDocumentPage({ userId: 'me', state: 'OWNER_TRASHED', page: 1 }, { list })
    expect(result.documents.map((row) => row.id)).toEqual(['own-1'])
    expect(result.hasNext).toBe(false)
  })

  it('stops obsolete scans before another request', async () => {
    let cancelled = false
    const list = vi.fn(async () => { cancelled = true; return { documents: Array.from({ length: 100 }, (_, index) => other(index)) } })
    expect(await loadDocumentPage({ userId: 'me', state: 'OWNER_TRASHED', page: 1 }, { list, isCancelled: () => cancelled })).toBeNull()
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('propagates a failed source page instead of rendering incomplete personal results', async () => {
    const list = vi.fn().mockResolvedValueOnce({ documents: Array.from({ length: 100 }, (_, index) => other(index)) })
      .mockRejectedValueOnce(new Error('offline'))
    await expect(loadDocumentPage({ userId: 'me', state: 'OWNER_TRASHED', page: 1 }, { list })).rejects.toThrow('offline')
  })

  it('fills normal pages across personal trash while retaining foreign owner trash access', async () => {
    const trash = Array.from({length: 100}, (_, i) => document({id: `trash-${i}`, documentState: 'OWNER_TRASHED'}))
    const visible = Array.from({length: 21}, (_, i) => document({id: `visible-${i}`, ownerId: 'other', documentState: 'OWNER_TRASHED', access: {permission: 'EDITOR', source: 'WORKSPACE'}}))
    const list = vi.fn().mockResolvedValueOnce({documents: trash}).mockResolvedValueOnce({documents: visible})
    const result = await loadDocumentPage({userId: 'me', state: '', page: 1}, {list})
    expect(result.documents).toEqual(visible.slice(0, 20))
    expect(result.hasNext).toBe(true)
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('preserves ordinary server pagination for Active and All', async () => {
    const list = vi.fn().mockResolvedValue({ documents: [document({ ownerId: 'other' })] })
    const result = await loadDocumentPage({ userId: 'me', state: 'ACTIVE', page: 4 }, { list })
    expect(list).toHaveBeenCalledExactlyOnceWith({ search: undefined, state: 'ACTIVE', page: 4, limit: 20 })
    expect(result.documents[0].ownerId).toBe('other')
    expect(result.hasNext).toBe(false)
  })

  it('does not request personal trash without a current identity', async () => {
    const list = vi.fn()
    await expect(loadDocumentPage({ state: 'OWNER_TRASHED', page: 1 }, { list })).rejects.toThrow('current user')
    expect(list).not.toHaveBeenCalled()
  })
})

describe('lifecycle submissions', () => {
  it('prevents duplicate in-flight and repeated successful mutations', async () => {
    let resolve
    const request = new Promise((done) => { resolve = done })
    const api = { trashDocument: vi.fn(() => request) }
    const submit = createLifecycleSubmission(api)
    const first = submit('trash', 'doc-1')
    expect(await submit('trash', 'doc-1')).toBeNull()
    const updated = document({ documentState: 'OWNER_TRASHED' })
    resolve({ document: updated })
    expect(await first).toBe(updated)
    expect(await submit('trash', 'doc-1')).toBeNull()
    expect(api.trashDocument).toHaveBeenCalledTimes(1)
  })

  it('surfaces errors and validates the mutation response without fabricating access', async () => {
    const api = { restoreDocument: vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ document: { id: 'doc-1', documentState: 'ACTIVE', ownerId: 'me' } }) }
    const submit = createLifecycleSubmission(api)
    await expect(submit('restore', 'doc-1')).rejects.toThrow('offline')
    const updated = await submit('restore', 'doc-1')
    expect(updated.access).toBeUndefined()
    const invalid = createLifecycleSubmission({ permanentlyRemoveDocument: vi.fn().mockResolvedValue({ document: { id: 'other' } }) })
    await expect(invalid('remove', 'doc-1')).rejects.toThrow('Unexpected lifecycle response')
  })
})
