import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { api } from '../../lib/api/client.js'
import { documentsApi } from '../documents/documents.api.js'
import { LifecycleConfirmation } from '../documents/DocumentLifecycleActions.jsx'
import { workspacesApi } from './workspaces.api.js'
import WorkspaceLifecycleActions from './WorkspaceLifecycleActions.jsx'
import { WorkspaceCard } from './WorkspacesPage.jsx'
import { AssociationList } from './WorkspaceDocuments.jsx'
import { associationActions, canAttachDocument, canManageAssociations, createWorkspaceSubmission,
  loadAttachmentCandidates, partitionAssociations, workspaceActionError, workspaceLifecycleActions,
  workspaceLifecycleCopy } from './workspaceLifecycle.js'

afterEach(() => vi.restoreAllMocks())
const workspace = (overrides = {}) => ({ id: 'workspace-1', ownerId: 'me', name: 'Team notes', workspaceState: 'ACTIVE', ...overrides })
const document = (overrides = {}) => ({ id: 'document-1', ownerId: 'other', title: 'Shared notes',
  documentState: 'ACTIVE', associationState: 'ACTIVE', access: { permission: 'EDITOR', source: 'DIRECT' }, ...overrides })
const markup = (element) => renderToStaticMarkup(<MemoryRouter>{element}</MemoryRouter>)

describe('workspace and adoption endpoints', () => {
  it.each([
    ['trashWorkspace', 'delete', '/workspaces/workspace-1'],
    ['restoreWorkspace', 'post', '/workspaces/workspace-1/restore'],
    ['permanentlyDeleteWorkspace', 'delete', '/workspaces/workspace-1/permanent'],
  ])('%s uses the existing route without a spoofable owner body', async (method, verb, route) => {
    const request = vi.spyOn(api, verb).mockResolvedValue({})
    await workspacesApi[method]('workspace-1')
    expect(request).toHaveBeenCalledExactlyOnceWith(route)
  })

  it('adopts with an explicit workspace through the existing document endpoint', async () => {
    const request = vi.spyOn(api, 'post').mockResolvedValue({})
    await documentsApi.adoptDocument('document-1', 'workspace-1')
    expect(request).toHaveBeenCalledExactlyOnceWith('/documents/document-1/adopt', { workspaceId: 'workspace-1' })
  })

  it('keeps association removal/restoration distinct from personal removal', async () => {
    const remove = vi.spyOn(api, 'delete').mockResolvedValue({})
    const restore = vi.spyOn(api, 'post').mockResolvedValue({})
    await workspacesApi.removeWorkspaceDocument('workspace-1', 'document-1')
    await workspacesApi.restoreWorkspaceDocument('workspace-1', 'document-1')
    expect(remove).toHaveBeenCalledExactlyOnceWith('/workspaces/workspace-1/documents/document-1')
    expect(restore).toHaveBeenCalledExactlyOnceWith('/workspaces/workspace-1/documents/document-1/restore')
  })
})

describe('workspace owner recovery from listing', () => {
  it('uses actual workspace ownership rather than arbitrary membership claims', () => {
    expect(workspaceLifecycleActions(workspace(), 'me')).toEqual(['trashWorkspace'])
    expect(workspaceLifecycleActions(workspace({ workspaceState: 'TRASHED' }), 'me')).toEqual(['restoreWorkspace', 'deleteWorkspace'])
    expect(workspaceLifecycleActions(workspace({ ownerId: 'other' }), 'me')).toEqual([])
    expect(workspaceLifecycleActions(workspace(), undefined)).toEqual([])
  })

  it('makes trashed owner workspaces recoverable without an inaccessible detail link', () => {
    const html = markup(<WorkspaceCard workspace={workspace({ workspaceState: 'TRASHED' })} userId="me" />)
    expect(html).toContain('Restore workspace')
    expect(html).toContain('Permanently delete workspace')
    expect(html).not.toContain('<a ')
  })

  it('does not show owner controls to another workspace member', () => {
    const html = markup(<WorkspaceCard workspace={workspace({ workspaceState: 'TRASHED' })} userId="viewer" />)
    expect(html).not.toContain('aria-label="Restore workspace:')
    expect(html).not.toContain('aria-label="Permanently delete workspace:')
    expect(html).not.toContain('<a ')
    expect(markup(<WorkspaceLifecycleActions workspace={workspace()} userId="editor" />)).toBe('')
  })

  it('keeps active workspace links and owner trash controls', () => {
    const html = markup(<WorkspaceCard workspace={workspace()} userId="me" />)
    expect(html).toContain('href="/workspaces/workspace-1"')
    expect(html).toContain('Trash workspace')
    expect(html).not.toContain('Restore workspace')
  })
})

describe('association and explicit adoption authority', () => {
  it.each(['OWNER', 'EDITOR'])('%s can remove and restore associations in an active workspace', (role) => {
    expect(canManageAssociations(workspace(), role)).toBe(true)
    expect(associationActions(workspace(), role, document(), 'me')).toEqual(['removeAssociation'])
    expect(associationActions(workspace(), role, document({ associationState: 'WORKSPACE_TRASHED' }), 'me')).toEqual(['restoreAssociation'])
  })

  it.each(['VIEWER', undefined])('%s cannot manage associations', (role) => {
    expect(associationActions(workspace(), role, document(), 'me')).toEqual([])
  })

  it('freezes all association/adoption actions while the workspace is trashed', () => {
    expect(canManageAssociations(workspace({ workspaceState: 'TRASHED' }), 'OWNER')).toBe(false)
    expect(associationActions(workspace({ workspaceState: 'TRASHED' }), 'OWNER', document(), 'me')).toEqual([])
    expect(associationActions(workspace({ workspaceState: 'TRASHED' }), 'OWNER', document({ ownerId: null, documentState: 'ORPHANED' }), 'me')).toEqual([])
  })

  it('offers explicit adoption only to the current owner of a historical active workspace', () => {
    const orphan = document({ ownerId: null, documentState: 'ORPHANED', associationState: 'WORKSPACE_TRASHED' })
    expect(associationActions(workspace(), 'OWNER', orphan, 'me')).toEqual(['adoptDocument'])
    expect(associationActions(workspace(), 'EDITOR', orphan, 'me')).toEqual([])
    expect(associationActions(workspace(), 'OWNER', orphan, 'another-owner')).toEqual([])
    expect(associationActions(workspace(), 'OWNER', { ...orphan, ownerId: 'someone' }, 'me')).toEqual([])
  })

  it('never renders ordinary restore or normal document links for orphan history', () => {
    const orphan = document({ ownerId: null, documentState: 'ORPHANED', associationState: 'WORKSPACE_TRASHED' })
    const html = markup(<AssociationList heading="Removed associations" documents={[orphan]} workspace={workspace()} role="OWNER" userId="me" />)
    expect(html).toContain('Adopt orphaned document')
    expect(html).not.toContain('Restore association')
    expect(html).not.toContain('href="/documents/')
    expect(html).not.toContain('Workspace-managed')
    const editorHtml = markup(<AssociationList heading="Removed associations" documents={[orphan]} workspace={workspace()} role="EDITOR" userId="editor" />)
    expect(editorHtml).not.toContain('Adopt orphaned document:')
  })

  it('keeps owner-trash associations manageable without restoring personal ownership', () => {
    const row = document({ documentState: 'OWNER_TRASHED', ownerId: 'someone' })
    const html = markup(<AssociationList heading="Active associations" documents={[row]} workspace={workspace()} role="EDITOR" userId="editor" />)
    expect(html).toContain('href="/documents/document-1"')
    expect(html).toContain('Remove from workspace')
    expect(html).toContain('In owner trash; workspace access is independent')
    expect(associationActions(workspace(), 'EDITOR', { ...row, associationState: 'WORKSPACE_TRASHED' }, 'editor')).toEqual(['restoreAssociation'])
  })

  it('separates active and removed associations and preserves ownerless indicators', () => {
    const rows = [document({ ownerId: null }), document({ id: 'removed', associationState: 'WORKSPACE_TRASHED' })]
    const sections = partitionAssociations(rows)
    expect(sections.active.map((row) => row.id)).toEqual(['document-1'])
    expect(sections.removed.map((row) => row.id)).toEqual(['removed'])
    expect(markup(<AssociationList heading="Active associations" documents={sections.active} workspace={workspace()} role="VIEWER" userId="viewer" />)).toContain('Workspace-managed (no personal owner)')
  })
})

describe('LC-D11 attachment discovery and permission precedence', () => {
  it('allows source owners/effective editors but never infers a higher workspace grant', () => {
    expect(canAttachDocument(document({ ownerId: 'me', access: undefined }), 'me')).toBe(true)
    expect(canAttachDocument(document(), 'me')).toBe(true)
    expect(canAttachDocument(document({ access: { permission: 'EDITOR', source: 'WORKSPACE' } }), 'me')).toBe(true)
    expect(canAttachDocument(document({ access: { permission: 'VIEWER', source: 'DIRECT' }, workspacePermission: 'EDITOR' }), 'me')).toBe(false)
    expect(canAttachDocument(document({ access: null }), 'me')).toBe(false)
    expect(canAttachDocument(document(), null)).toBe(false)
  })

  it.each(['OWNER_TRASHED', 'ORPHANED'])('rejects %s attachment regardless of owner/editor status', (documentState) => {
    expect(canAttachDocument(document({ documentState, ownerId: 'me' }), 'me')).toBe(false)
  })

  it('scans beyond the first server page, excludes every existing association and paginates eligible sources', async () => {
    const viewers = Array.from({ length: 100 }, (_, i) => document({ id: `viewer-${i}`, access: { permission: 'VIEWER' } }))
    const editors = Array.from({ length: 24 }, (_, i) => document({ id: `editor-${i}` }))
    const rows = [...viewers, ...editors]
    const list = vi.fn(async ({ page, limit }) => ({ documents: rows.slice((page - 1) * limit, page * limit) }))
    const associations = [{ id: 'editor-0', associationState: 'ACTIVE' }, { id: 'editor-1', associationState: 'WORKSPACE_TRASHED' }]
    const first = await loadAttachmentCandidates({ userId: 'me', search: 'notes', associations }, { list })
    expect(first.documents).toHaveLength(20); expect(first.hasNext).toBe(true)
    expect(first.documents[0].id).toBe('editor-2')
    expect(list).toHaveBeenCalledTimes(2)
    expect(list.mock.calls.every(([query]) => query.state === 'ACTIVE' && query.search === 'notes')).toBe(true)
    const second = await loadAttachmentCandidates({ userId: 'me', page: 2, associations }, { list })
    expect(second.documents.map((row) => row.id)).toEqual(['editor-22', 'editor-23']); expect(second.hasNext).toBe(false)
  })

  it('stops stale discovery and propagates source-page failures', async () => {
    let cancelled = false
    const list = vi.fn(async () => { cancelled = true; return { documents: [] } })
    expect(await loadAttachmentCandidates({ userId: 'me' }, { list, isCancelled: () => cancelled })).toBeNull()
    expect(list).toHaveBeenCalledTimes(1)
    await expect(loadAttachmentCandidates({ userId: 'me' }, { list: vi.fn().mockRejectedValue(new Error('offline')) })).rejects.toThrow('offline')
    await expect(loadAttachmentCandidates({ userId: undefined }, { list })).rejects.toThrow('current user')
  })
})

describe('confirmation semantics, state and safe errors', () => {
  it.each(Object.keys(workspaceLifecycleCopy))('%s uses its specific confirmation and busy state', (action) => {
    const copy = workspaceLifecycleCopy[action]
    const html = markup(<LifecycleConfirmation copy={copy} title="Team notes" pending onCancel={() => {}} onConfirm={() => {}} />)
    expect(html).toContain(copy.description)
    expect(html).toContain(copy.pending)
    expect(html).toContain('role="alertdialog"')
    expect(html.match(/disabled=""/g)).toHaveLength(2)
  })

  it('distinguishes workspace deletion, association removal and personal ownership', () => {
    expect(workspaceLifecycleCopy.deleteWorkspace.description).toContain('other active workspace associations survive')
    expect(workspaceLifecycleCopy.deleteWorkspace.description).toContain('seven-day retention')
    expect(workspaceLifecycleCopy.removeAssociation.description).toContain('not personal document ownership')
    expect(workspaceLifecycleCopy.restoreAssociation.description).toContain('Orphaned documents require explicit adoption')
    expect(workspaceLifecycleCopy.trashWorkspace.description).toContain('still protect ownerless documents')
    expect(workspaceLifecycleCopy.adoptDocument.description).toContain('without assigning personal ownership')
    expect(workspaceLifecycleCopy.adoptDocument.description).toContain('server rejects adoption at or after seven days')
  })

  it.each([
    [{ status: 401 }, 'session expired'], [{ status: 403 }, 'permissions changed'],
    [{ status: 404 }, 'no longer available'], [{ status: 409 }, 'window has expired'],
    [{ status: 0 }, 'could not be confirmed'], [{ details: { resyncRequired: true } }, 'may have completed'],
  ])('handles %j without claiming unauthorized local access', (error, phrase) => {
    expect(workspaceActionError(error)).toContain(phrase)
  })

  it('uses Refresh after errors or successful actions rather than repeating mutations', () => {
    const html = markup(<LifecycleConfirmation copy={workspaceLifecycleCopy.deleteWorkspace} title="Team notes"
      completed error="Refresh failed" onCancel={() => {}} onRefresh={() => {}} />)
    expect(html).toContain('role="status"'); expect(html).toContain('role="alert"')
    expect(html).toContain('>Refresh</button>')
    expect(html).not.toContain('>Permanently delete workspace</button>')
  })
})

describe('mutation dispatch, duplicate prevention and response validation', () => {
  it.each([
    ['trashWorkspace', 'trashWorkspace', { workspace: workspace() }],
    ['restoreWorkspace', 'restoreWorkspace', { workspace: workspace() }],
    ['deleteWorkspace', 'permanentlyDeleteWorkspace', { message: 'Workspace permanently deleted' }],
    ['removeAssociation', 'removeWorkspaceDocument', { association: { workspaceId: 'workspace-1', documentId: 'document-1' } }],
    ['restoreAssociation', 'restoreWorkspaceDocument', { association: { workspaceId: 'workspace-1', documentId: 'document-1' } }],
    ['attachDocument', 'addWorkspaceDocument', { association: { workspaceId: 'workspace-1', documentId: 'document-1' } }],
  ])('%s dispatches only its matching operation', async (action, method, response) => {
    const api = { [method]: vi.fn().mockResolvedValue(response) }
    const submit = createWorkspaceSubmission(api)
    expect(await submit(action, 'workspace-1', 'document-1')).toBe(response)
    expect(api[method]).toHaveBeenCalledTimes(1)
    if (action === 'attachDocument') expect(api[method]).toHaveBeenCalledWith('workspace-1', { documentId: 'document-1' })
  })

  it('uses explicit adoption rather than ordinary restoration for an orphan', async () => {
    const api = { restoreWorkspaceDocument: vi.fn() }, documents = { adoptDocument: vi.fn().mockResolvedValue({ document: { id: 'document-1' } }) }
    await createWorkspaceSubmission(api, documents)('adoptDocument', 'workspace-1', 'document-1')
    expect(documents.adoptDocument).toHaveBeenCalledExactlyOnceWith('document-1', 'workspace-1')
    expect(api.restoreWorkspaceDocument).not.toHaveBeenCalled()
  })

  it('latches duplicate submissions through completion until the view refreshes', async () => {
    let resolve
    const response = new Promise((done) => { resolve = done })
    const api = { permanentlyDeleteWorkspace: vi.fn(() => response) }, submit = createWorkspaceSubmission(api)
    const first = submit('deleteWorkspace', 'workspace-1')
    expect(await submit('deleteWorkspace', 'workspace-1')).toBeNull()
    resolve({ message: 'Workspace permanently deleted' }); await first
    expect(await submit('deleteWorkspace', 'workspace-1')).toBeNull()
    expect(api.permanentlyDeleteWorkspace).toHaveBeenCalledTimes(1)
  })

  it('propagates backend revalidation/expiry failures and rejects mismatched responses', async () => {
    const denied = { status: 403 }, api = { addWorkspaceDocument: vi.fn().mockRejectedValue(denied) }
    await expect(createWorkspaceSubmission(api)('attachDocument', 'workspace-1', 'document-1')).rejects.toBe(denied)
    const documents = { adoptDocument: vi.fn().mockRejectedValue({ status: 409 }) }
    await expect(createWorkspaceSubmission({}, documents)('adoptDocument', 'workspace-1', 'document-1')).rejects.toMatchObject({ status: 409 })
    const mismatch = { restoreWorkspaceDocument: vi.fn().mockResolvedValue({ association: { workspaceId: 'other', documentId: 'document-1' } }) }
    await expect(createWorkspaceSubmission(mismatch)('restoreAssociation', 'workspace-1', 'document-1')).rejects.toThrow('Unexpected workspace lifecycle response')
  })
})
