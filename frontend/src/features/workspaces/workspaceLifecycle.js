import { workspacesApi } from './workspaces.api.js'
import { documentsApi } from '../documents/documents.api.js'
import { canEditDocument, isDocumentOwner } from '../documents/documentLifecycle.js'

export function isWorkspaceOwner(workspace, userId) {
  return typeof userId === 'string' && userId.length > 0 && workspace?.ownerId === userId
}

export function workspaceLifecycleActions(workspace, userId) {
  if (!isWorkspaceOwner(workspace, userId)) return []
  if (workspace.workspaceState === 'ACTIVE') return ['trashWorkspace']
  if (workspace.workspaceState === 'TRASHED') return ['restoreWorkspace', 'deleteWorkspace']
  return []
}

export function canManageAssociations(workspace, role) {
  return workspace?.workspaceState === 'ACTIVE' && ['OWNER', 'EDITOR'].includes(role)
}

export function associationActions(workspace, role, document, userId) {
  if (!canManageAssociations(workspace, role)) return []
  if (document.documentState === 'ORPHANED') {
    return document.ownerId === null && role === 'OWNER' && isWorkspaceOwner(workspace, userId)
      ? ['adoptDocument'] : []
  }
  if (!['ACTIVE', 'OWNER_TRASHED'].includes(document.documentState)) return []
  if (document.associationState === 'ACTIVE') return ['removeAssociation']
  if (document.associationState === 'WORKSPACE_TRASHED') return ['restoreAssociation']
  return []
}

export function canAttachDocument(document, userId) {
  return typeof userId === 'string' && userId.length > 0 && document?.documentState === 'ACTIVE' &&
    (isDocumentOwner(document, userId) || canEditDocument(document))
}

export function partitionAssociations(documents) {
  return {
    active: documents.filter((row) => row.associationState === 'ACTIVE'),
    removed: documents.filter((row) => row.associationState === 'WORKSPACE_TRASHED'),
  }
}

export const workspaceLifecycleCopy = {
  trashWorkspace: {
    label: 'Trash workspace', pending: 'Trashing…', success: 'Workspace moved to trash.',
    description: 'This trashes the workspace, not your personal documents. Workspace access is suspended. Memberships and document associations are preserved, and active associations still protect ownerless documents until permanent workspace deletion. The owner can restore this workspace from the Workspaces listing.',
  },
  restoreWorkspace: {
    label: 'Restore workspace', pending: 'Restoring…', success: 'Workspace restored.',
    description: 'Restore workspace access using its preserved memberships and active document associations. This does not restore removed associations, adopt orphaned documents, or recreate revoked direct document grants.',
  },
  deleteWorkspace: {
    label: 'Permanently delete workspace', pending: 'Deleting…', success: 'Workspace permanently deleted. Protected documents survive.',
    description: 'Permanently delete this workspace, its memberships and its associations. This cannot be undone. Personally owned documents and documents protected by other active workspace associations survive. An ownerless document losing its final active association becomes orphaned with seven-day retention; eligible owners of active workspaces with historical associations must explicitly adopt it before expiry.',
  },
  removeAssociation: {
    label: 'Remove from workspace', pending: 'Removing…', success: 'Document association removed.',
    description: 'Remove only this workspace association, not personal document ownership. Personally owned documents and documents with other active associations survive. If this removes the last active association of an ownerless document, it becomes orphaned with seven-day retention and requires explicit adoption. Active associations in trashed workspaces also provide protection.',
  },
  restoreAssociation: {
    label: 'Restore association', pending: 'Restoring…', success: 'Document association restored.',
    description: 'Restore only this document association and its workspace-derived access. This does not restore personal document ownership or revoked direct grants. Orphaned documents require explicit adoption instead.',
  },
  adoptDocument: {
    label: 'Adopt orphaned document', pending: 'Adopting…', success: 'Orphaned document adopted into this workspace; it has no personal owner.',
    description: 'Explicitly adopt this ownerless orphan into your active workspace using its historical association. This restores the association and activates the document without assigning personal ownership. The server rejects adoption at or after seven days from orphaning. Retention eligibility is checked when you confirm.',
  },
  attachDocument: {
    label: 'Attach document', pending: 'Attaching…', success: 'Document attached to workspace.',
    description: 'Give workspace members access through a new association. You must manage documents in this active workspace and own or have effective EDITOR permission on the ACTIVE source document. The server rechecks both permissions. Personal ownership is unchanged; this action cannot adopt an orphan.',
  },
}

export function workspaceActionError(error) {
  if (error?.details?.resyncRequired) return 'The operation may have completed. Refresh before continuing.'
  if (error?.status === 401) return 'Your session expired. Sign in again before continuing.'
  if (error?.status === 403) return 'Your workspace or document permissions changed. Refresh to see current access.'
  if (error?.status === 404) return 'The workspace, document or historical association is no longer available. Refresh the list.'
  if (error?.status === 409) return 'The lifecycle state changed, or the orphan adoption window has expired. Refresh before continuing.'
  return 'The request could not be confirmed. Refresh to check the current state before trying again.'
}

export function createWorkspaceSubmission(workspaceApi = workspacesApi, documentApi = documentsApi) {
  let locked = false
  return async (action, workspaceId, documentId) => {
    if (locked) return null
    locked = true
    try {
      let result
      if (action === 'trashWorkspace') result = await workspaceApi.trashWorkspace(workspaceId)
      else if (action === 'restoreWorkspace') result = await workspaceApi.restoreWorkspace(workspaceId)
      else if (action === 'deleteWorkspace') result = await workspaceApi.permanentlyDeleteWorkspace(workspaceId)
      else if (action === 'removeAssociation') result = await workspaceApi.removeWorkspaceDocument(workspaceId, documentId)
      else if (action === 'restoreAssociation') result = await workspaceApi.restoreWorkspaceDocument(workspaceId, documentId)
      else if (action === 'attachDocument') result = await workspaceApi.addWorkspaceDocument(workspaceId, { documentId })
      else if (action === 'adoptDocument') result = await documentApi.adoptDocument(documentId, workspaceId)
      else throw new Error('Unsupported workspace lifecycle action')
      const valid = ['trashWorkspace', 'restoreWorkspace'].includes(action)
        ? result?.workspace?.id === workspaceId
        : action === 'deleteWorkspace' ? typeof result?.message === 'string'
          : action === 'adoptDocument' ? result?.document?.id === documentId
            : result?.association?.documentId === documentId && result?.association?.workspaceId === workspaceId
      if (!valid) throw new Error('Unexpected workspace lifecycle response')
      return result
    } catch (error) {
      locked = false
      throw error
    }
  }
}

// Filter using the effective permission returned by the backend; never combine
// direct/workspace grants locally. Scan before slicing so sparse permission
// matches and later source pages cannot make the picker falsely appear empty.
export async function loadAttachmentCandidates({ userId, search, page = 1, associations = [] }, {
  list = (options) => documentsApi.listDocuments(options), isCancelled = () => false,
} = {}) {
  if (typeof userId !== 'string' || !userId) throw new Error('A current user is required')
  const existing = new Set(associations.map((row) => row.id))
  const seen = new Set(), candidates = []
  const offset = (page - 1) * 20
  for (let sourcePage = 1; !isCancelled(); sourcePage += 1) {
    const payload = await list({ state: 'ACTIVE', search, page: sourcePage, limit: 100 })
    if (isCancelled()) return null
    if (!Array.isArray(payload?.documents)) throw new Error('Unexpected document listing')
    for (const document of payload.documents) {
      if (canAttachDocument(document, userId) && !existing.has(document.id) && !seen.has(document.id)) {
        seen.add(document.id); candidates.push(document)
      }
    }
    if (candidates.length > offset + 20 || payload.documents.length < 100) {
      return { documents: candidates.slice(offset, offset + 20), hasNext: candidates.length > offset + 20 }
    }
  }
  return null
}
