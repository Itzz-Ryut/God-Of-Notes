import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { documentsApi } from '../documents/documents.api.js'
import { createLifecycleSubmission } from '../documents/documentLifecycle.js'
import { workspacesApi } from '../workspaces/workspaces.api.js'
import { createWorkspaceSubmission } from '../workspaces/workspaceLifecycle.js'
import { Sidebar } from '../../components/layout/Sidebar.jsx'
import { RequireAuth } from '../auth/RequireAuth.jsx'
import { router } from '../../app/router.jsx'
import TrashPage, { TrashResults, TrashTabs } from './TrashPage.jsx'
import { loadTrashPage, parseTrashParams, updateTrashParams } from './trashData.js'

const auth = vi.hoisted(() => ({ user: { id: 'me' }, status: 'authenticated' }))
vi.mock('../auth/auth.context.jsx', async (original) => ({ ...await original(), useAuth: () => auth }))
// Inspect the real route declarations without creating a browser history in Node.
vi.mock('react-router-dom', async (original) => ({ ...await original(), createBrowserRouter: (routes) => ({ routes }) }))
afterEach(() => { vi.restoreAllMocks(); auth.status = 'authenticated' })

const document = (overrides = {}) => ({ id: 'doc-1', title: 'Notes', ownerId: 'me', documentState: 'OWNER_TRASHED',
  access: { permission: 'VIEWER', source: 'OWNER' }, ...overrides })
const workspace = (overrides = {}) => ({ id: 'workspace-1', name: 'Team notes', ownerId: 'me', workspaceState: 'TRASHED', ...overrides })
const markup = (element, location = '/trash') => renderToStaticMarkup(<MemoryRouter initialEntries={[location]}>{element}</MemoryRouter>)
const resultView = (props = {}) => markup(<TrashResults tab="documents" userId="me" page={1} search=""
  onRefresh={() => {}} onPage={() => {}} onClearSearch={() => {}} {...props} />)

describe('protected route and navigation', () => {
  it('nests /trash under RequireAuth while keeping existing product routes', () => {
    const layout = router.routes.find((route) => route.children?.some((child) => child.path === 'trash'))
    expect(layout.element.type).toBe(RequireAuth)
    expect(layout.children.find((route) => route.path === 'trash').element.type).toBe(TrashPage)
    expect(layout.children.map((route) => route.path)).toEqual(expect.arrayContaining([
      'documents', 'documents/:documentId', 'workspaces', 'workspaces/:workspaceId',
    ]))
  })

  it('withholds Trash while authentication is being checked', () => {
    auth.status = 'checking'
    const html = markup(<RequireAuth><TrashPage /></RequireAuth>)
    expect(html).toContain('Checking your session')
    expect(html).not.toContain('Trash categories')
  })

  it('withholds Trash from unauthenticated visitors', () => {
    auth.status = 'unauthenticated'
    expect(markup(<RequireAuth><TrashPage /></RequireAuth>)).not.toContain('Trash categories')
  })

  it('adds an active sidebar item while preserving Documents and Workspaces', () => {
    const html = markup(<Sidebar />, '/trash?tab=workspaces')
    expect(html).toContain('href="/documents"')
    expect(html).toContain('href="/workspaces"')
    expect(html).toMatch(/aria-current="page"[^>]*href="\/trash"/)
    expect(html).toContain('Trash</a>')
  })
})

describe('tabs, search and URL pagination', () => {
  it.each([
    ['documents', 'workspaces'], ['workspaces', 'documents'],
  ])('switches %s to %s without carrying over a later page or losing search', (previous, next) => {
    const params = new URLSearchParams({ tab: previous, search: 'retained search', page: '8' })
    const updated = updateTrashParams(params, { tab: next, page: 1 })
    const parsed = parseTrashParams(updated)
    expect(parsed).toMatchObject({ tab: next, search: 'retained search', page: 1 })
    expect(params.get('page')).toBe('8')
    const html = markup(<TrashTabs tab={parsed.tab} onChange={() => {}} />)
    expect(html).toContain(`id="trash-tab-${next}" aria-selected="true"`)
    expect(html).toContain(`id="trash-tab-${previous}" aria-selected="false"`)
  })

  it.each(['-1', '0', 'no', 'Infinity', '99999999999999999999999'])('normalizes invalid page %s', (page) => {
    expect(parseTrashParams(new URLSearchParams({ tab: 'invalid', page }))).toMatchObject({ tab: 'documents', page: 1 })
  })

  it('resets search/mutation pagination while retaining the active tab', () => {
    const params = new URLSearchParams('tab=workspaces&page=3&search=old')
    expect(parseTrashParams(updateTrashParams(params, { page: 1, search: ' new ' })))
      .toMatchObject({ tab: 'workspaces', page: 1, search: 'new' })
    expect(parseTrashParams(updateTrashParams(params, { page: 1 })))
      .toMatchObject({ tab: 'workspaces', page: 1, search: 'old' })
    expect(updateTrashParams(params, { search: '', page: 1 }).get('search')).toBeNull()
  })

  it.each(['documents', 'workspaces'])('renders the URL-selected %s tab and its own loading state', (tab) => {
    const html = markup(<TrashPage />, `/trash?tab=${tab}&search=notes&page=2`)
    expect(html).toContain(`id="trash-tab-${tab}" aria-selected="true"`)
    expect(html).toContain(`Loading trashed ${tab}`)
    expect(html).toContain('value="notes"')
    expect(html).toContain('role="tabpanel"')
  })
})

describe('ownership-scoped loading and pagination', () => {
  it('reuses the document paginator with forced OWNER_TRASHED state and current ownership', async () => {
    const rows = [...Array.from({ length: 100 }, (_, i) => document({ id: `other-${i}`, ownerId: 'other' })),
      ...Array.from({ length: 23 }, (_, i) => document({ id: `mine-${i}` })),
      document({ id: 'active', documentState: 'ACTIVE' }), document({ id: 'orphan', ownerId: null, documentState: 'ORPHANED' })]
    const list = vi.spyOn(documentsApi, 'listDocuments').mockImplementation(async ({ page, limit }) =>
      ({ documents: rows.slice((page - 1) * limit, page * limit) }))
    const workspaces = vi.spyOn(workspacesApi, 'listWorkspaces').mockRejectedValue(new Error('Unexpected workspace request'))
    const first = await loadTrashPage({ userId: 'me', tab: 'documents', search: 'Notes', page: 1 })
    expect(first.items.map((row) => row.id)).toEqual(Array.from({ length: 20 }, (_, i) => `mine-${i}`))
    expect(first.hasNext).toBe(true)
    expect(list.mock.calls.every(([query]) => query.state === 'OWNER_TRASHED' && query.search === 'Notes')).toBe(true)
    const last = await loadTrashPage({ userId: 'me', tab: 'documents', page: 2 })
    expect(last.items.map((row) => row.id)).toEqual(['mine-20', 'mine-21', 'mine-22'])
    expect(last.hasNext).toBe(false)
    expect(workspaces).not.toHaveBeenCalled()
  })

  it('filters workspace ownership and lifecycle before pagination', async () => {
    const rows = [...Array.from({ length: 100 }, (_, i) => workspace({ id: `other-${i}`, ownerId: 'other' })),
      ...Array.from({ length: 23 }, (_, i) => workspace({ id: `mine-${i}`, name: `Notes ${i}` })),
      workspace({ id: 'active', workspaceState: 'ACTIVE' }), workspace({ id: 'ownerless', ownerId: null })]
    const list = vi.spyOn(workspacesApi, 'listWorkspaces').mockResolvedValue({ workspaces: rows })
    const documents = vi.spyOn(documentsApi, 'listDocuments').mockRejectedValue(new Error('Unexpected document request'))
    const first = await loadTrashPage({ userId: 'me', tab: 'workspaces', page: 1 })
    expect(first.items.map((row) => row.id)).toEqual(Array.from({ length: 20 }, (_, i) => `mine-${i}`))
    expect(first.hasNext).toBe(true)
    expect(list).toHaveBeenCalledExactlyOnceWith()
    const last = await loadTrashPage({ userId: 'me', tab: 'workspaces', page: 2 })
    expect(last.items.map((row) => row.id)).toEqual(['mine-20', 'mine-21', 'mine-22'])
    expect(last.hasNext).toBe(false)
    const searched = await loadTrashPage({ userId: 'me', tab: 'workspaces', page: 1, search: ' nOtEs 2 ' })
    expect(searched.items.map((row) => row.id)).toEqual(['mine-2', 'mine-20', 'mine-21', 'mine-22'])
    expect(documents).not.toHaveBeenCalled()
  })

  it('does not invent a next workspace page when exactly 20 owned trashed rows remain', async () => {
    const items = Array.from({ length: 20 }, (_, i) => workspace({ id: String(i) }))
    const result = await loadTrashPage({ userId: 'me', tab: 'workspaces' }, {
      listWorkspaces: async () => ({ workspaces: items }),
    })
    expect(result.items).toHaveLength(20)
    expect(result.hasNext).toBe(false)
  })

  it('ignores a cancelled workspace request after a tab/user change', async () => {
    let resolve, cancelled = false
    const response = new Promise((done) => { resolve = done })
    const pending = loadTrashPage({ userId: 'me', tab: 'workspaces' }, {
      listWorkspaces: () => response, isCancelled: () => cancelled,
    })
    cancelled = true; resolve({ workspaces: [workspace()] })
    expect(await pending).toBeNull()
  })

  it('does not request trash without a current user and propagates API failures', async () => {
    const listWorkspaces = vi.fn()
    await expect(loadTrashPage({ tab: 'workspaces' }, { listWorkspaces })).rejects.toThrow('current user')
    expect(listWorkspaces).not.toHaveBeenCalled()
    await expect(loadTrashPage({ userId: 'me', tab: 'workspaces' }, {
      listWorkspaces: async () => { throw new Error('offline') },
    })).rejects.toThrow('offline')
    await expect(loadTrashPage({ userId: 'me', tab: 'workspaces' }, {
      listWorkspaces: async () => ({}),
    })).rejects.toThrow('Unexpected workspace listing')
  })
})

describe('loading, empty states, errors and reused action controls', () => {
  it.each(['documents', 'workspaces'])('shows only %s loading feedback while data is pending', (tab) => {
    const html = resultView({ tab, result: null })
    expect(html).toContain(`Loading trashed ${tab}`)
    expect(html).not.toContain('Restore')
    expect(html).not.toContain('Permanently')
  })

  it.each(['documents', 'workspaces'])('shows %s empty and search-empty states without deletion controls', (tab) => {
    const html = resultView({ tab, result: { items: [], hasNext: false } })
    expect(html).toContain(`No ${tab} in your trash.`)
    expect(html).not.toContain('Trash pages')
    const searched = resultView({ tab, search: 'missing', result: { items: [], hasNext: false } })
    expect(searched).toContain(`No matching ${tab} in your trash.`)
    expect(searched).toContain('Clear search')
  })

  it.each(['documents', 'workspaces'])('shows retryable %s errors without exposing internal messages', (tab) => {
    const html = resultView({ tab, result: { error: new Error('private internals') } })
    expect(html).toContain('role="alert"')
    expect(html).toContain('Try again')
    expect(html).not.toContain('private internals')
    expect(html).not.toContain('Restore')
  })

  it('reuses document restore/permanent-ownership-removal controls, without adoption', () => {
    const html = resultView({ result: { items: [document()], hasNext: false } })
    expect(html).toContain('Restore document')
    expect(html).toContain('Permanently remove personal ownership')
    expect(html).not.toContain('Adopt')
    expect(html).not.toContain('Restore association')
  })

  it('reuses workspace recovery controls without inaccessible detail links or association controls', () => {
    const html = resultView({ tab: 'workspaces', result: { items: [workspace()], hasNext: false } })
    expect(html).toContain('Restore workspace')
    expect(html).toContain('Permanently delete workspace')
    expect(html).not.toContain('href="/workspaces/workspace-1"')
    expect(html).not.toContain('Adopt')
    expect(html).not.toContain('Remove from workspace')
  })

  it('renders next/previous controls from scoped pagination rather than raw page fullness', () => {
    const first = resultView({ result: { items: [document()], hasNext: true } })
    expect(first).toContain('disabled="">Previous')
    expect(first).toContain('Page 1')
    const last = resultView({ page: 2, result: { items: [], hasNext: false } })
    expect(last).toContain('Page 2')
    expect(last).toContain('disabled="">Next')
    expect(last).not.toContain('disabled="">Previous')
  })
})

describe('refresh after existing lifecycle mutations', () => {
  it('removes restored and personally removed documents from trash without assuming physical deletion', async () => {
    const rows = [document({ id: 'restore' }), document({ id: 'remove' })]
    vi.spyOn(documentsApi, 'listDocuments').mockImplementation(async () => ({ documents: rows }))
    vi.spyOn(documentsApi, 'restoreDocument').mockImplementation(async (id) => {
      const row = rows.find((item) => item.id === id); row.documentState = 'ACTIVE'
      return { document: row }
    })
    vi.spyOn(documentsApi, 'permanentlyRemoveDocument').mockImplementation(async (id) => {
      const row = rows.find((item) => item.id === id); row.ownerId = null; row.documentState = 'ACTIVE'
      return { document: row }
    })
    const query = { userId: 'me', tab: 'documents', page: 1 }
    expect((await loadTrashPage(query)).items).toHaveLength(2)
    await createLifecycleSubmission()('restore', 'restore')
    expect((await loadTrashPage(query)).items.map((row) => row.id)).toEqual(['remove'])
    await createLifecycleSubmission()('remove', 'remove')
    expect((await loadTrashPage(query)).items).toEqual([])
    expect(rows.find((row) => row.id === 'remove')).toMatchObject({ ownerId: null, documentState: 'ACTIVE' })
  })

  it('removes restored/deleted workspaces after refreshing their owner-scoped listing', async () => {
    let rows = [workspace({ id: 'restore' }), workspace({ id: 'delete' })]
    vi.spyOn(workspacesApi, 'listWorkspaces').mockImplementation(async () => ({ workspaces: rows }))
    vi.spyOn(workspacesApi, 'restoreWorkspace').mockImplementation(async (id) => {
      const row = rows.find((item) => item.id === id); row.workspaceState = 'ACTIVE'
      return { workspace: row }
    })
    vi.spyOn(workspacesApi, 'permanentlyDeleteWorkspace').mockImplementation(async (id) => {
      rows = rows.filter((row) => row.id !== id)
      return { message: 'Workspace permanently deleted' }
    })
    const query = { userId: 'me', tab: 'workspaces', page: 1 }
    await createWorkspaceSubmission()('restoreWorkspace', 'restore')
    expect((await loadTrashPage(query)).items.map((row) => row.id)).toEqual(['delete'])
    await createWorkspaceSubmission()('deleteWorkspace', 'delete')
    expect((await loadTrashPage(query)).items).toEqual([])
  })
})
