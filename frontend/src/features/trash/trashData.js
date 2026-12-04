import { loadDocumentPage } from '../documents/documentLifecycle.js'
import { isWorkspaceOwner } from '../workspaces/workspaceLifecycle.js'
import { workspacesApi } from '../workspaces/workspaces.api.js'

export const TRASH_PAGE_SIZE = 20

export function parseTrashParams(params) {
  const rawSearch = params.get('search') ?? ''
  const rawPage = params.get('page') ?? ''
  const parsed = /^\d+$/.test(rawPage) ? Number(rawPage) : 1
  return {
    tab: params.get('tab') === 'workspaces' ? 'workspaces' : 'documents',
    rawSearch,
    search: rawSearch.trim(),
    page: Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1,
  }
}

export function updateTrashParams(params, updates) {
  const next = new URLSearchParams(params)
  for (const [key, value] of Object.entries(updates)) {
    const normalized = String(value ?? '').trim()
    if (!normalized || (key === 'page' && normalized === '1') || (key === 'tab' && normalized === 'documents')) next.delete(key)
    else next.set(key, normalized)
  }
  return next
}

export async function loadTrashPage({ userId, tab, search, page = 1 }, {
  documentPage = loadDocumentPage,
  listWorkspaces = () => workspacesApi.listWorkspaces(),
  isCancelled = () => false,
} = {}) {
  if (typeof userId !== 'string' || !userId) throw new Error('A current user is required')
  if (isCancelled()) return null
  if (tab === 'documents') {
    // Keep source-page scanning, ownership filtering and lookahead pagination
    // in the same implementation used by the existing Trashed filter.
    const payload = await documentPage({ userId, search, state: 'OWNER_TRASHED', page, pageSize: TRASH_PAGE_SIZE }, { isCancelled })
    return payload && !isCancelled() ? { items: payload.documents, hasNext: payload.hasNext } : null
  }
  if (tab !== 'workspaces') throw new Error('Unsupported trash tab')
  const payload = await listWorkspaces()
  if (isCancelled()) return null
  if (!Array.isArray(payload?.workspaces)) throw new Error('Unexpected workspace listing')
  // The workspace endpoint is unpaginated and returns all memberships. Filter
  // ownership/state/search before slicing; it has no owner or search query API.
  const query = (search ?? '').trim().toLocaleLowerCase()
  const owned = payload.workspaces.filter((workspace) =>
    isWorkspaceOwner(workspace, userId) && workspace.workspaceState === 'TRASHED' &&
    (!query || (workspace.name ?? '').toLocaleLowerCase().includes(query)))
  const offset = (page - 1) * TRASH_PAGE_SIZE
  return { items: owned.slice(offset, offset + TRASH_PAGE_SIZE), hasNext: owned.length > offset + TRASH_PAGE_SIZE }
}
