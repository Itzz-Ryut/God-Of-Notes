import { documentsApi } from './documents.api.js'

export function isDocumentOwner(document, userId) {
  return typeof userId === 'string' && userId.length > 0 && document?.ownerId === userId
}

// Reflect the backend's effective permission; lifecycle state alone is not an
// editability signal (an owner in trash can independently be a workspace editor).
export function canEditDocument(document) {
  return ['OWNER', 'EDITOR'].includes(document?.access?.permission)
}

export function personalLifecycleActions(document, userId) {
  if (!isDocumentOwner(document, userId)) return []
  if (document.documentState === 'ACTIVE') return ['trash']
  if (document.documentState === 'OWNER_TRASHED') return ['restore', 'remove']
  return []
}

export const lifecycleCopy = {
  trash: {
    label: 'Move to trash', pending: 'Moving…', success: 'Document moved to trash.',
    description: 'Trashing revokes all direct document grants. Eligible workspace members keep their workspace access, including editing where permitted.',
  },
  restore: {
    label: 'Restore document', pending: 'Restoring…', success: 'Document restored. Revoked direct grants were not recreated.',
    description: 'Restore this document to Active. Previously revoked direct grants will not be recreated.',
  },
  remove: {
    label: 'Permanently remove personal ownership', pending: 'Removing…', success: 'Personal ownership removed. Workspace access may remain.',
    description: 'This permanently removes your personal ownership and cannot be undone through personal restore. It does not necessarily delete the content: active workspace associations may retain it. Without active associations, the document becomes orphaned with seven-day retention.',
  },
}

export function lifecycleError(error) {
  if (error?.details?.resyncRequired || error?.details?.committed) {
    return 'The operation may have completed. Refresh this document before trying another action.'
  }
  if (error?.status === 401) return 'Your session expired. Sign in again before continuing.'
  if (error?.status === 403) return 'You no longer have permission to perform this personal lifecycle action. Refresh to see current access.'
  if (error?.status === 404) return 'This document is no longer available. Refresh your documents.'
  if (error?.status === 409) return 'The document state has changed. Refresh before trying another action.'
  return 'The request could not be confirmed. Refresh to check the document state before trying again.'
}

/** The API has no personal-trash visibility query. Filter accessible rows before
 * slicing normal or Trash pages. One extra visible row proves hasNext; a short
 * server page proves exhaustion. Active-only pages retain server pagination. */
export async function loadDocumentPage({ userId, search, state, page, pageSize = 20 }, {
  list = (options) => documentsApi.listDocuments(options),
  isCancelled = () => false,
} = {}) {
  if (state === 'ACTIVE') {
    const payload = await list({ search, state, page, limit: pageSize })
    const documents = Array.isArray(payload?.documents) ? payload.documents : []
    return { documents, hasNext: documents.length === pageSize }
  }
  if (typeof userId !== 'string' || !userId) throw new Error('A current user is required for document listings')
  const visible = []
  const seen = new Set()
  const offset = (page - 1) * pageSize
  for (let sourcePage = 1; !isCancelled(); sourcePage += 1) {
    const payload = await list({ search, state, page: sourcePage, limit: 100 })
    if (isCancelled()) return null
    const documents = Array.isArray(payload?.documents) ? payload.documents : []
    for (const document of documents) {
      if ((state === 'OWNER_TRASHED'
        ? isDocumentOwner(document, userId) && document.documentState === 'OWNER_TRASHED'
        : !(isDocumentOwner(document, userId) && document.documentState === 'OWNER_TRASHED')) && !seen.has(document.id)) {
        seen.add(document.id)
        visible.push(document)
      }
    }
    if (visible.length > offset + pageSize || documents.length < 100) {
      return { documents: visible.slice(offset, offset + pageSize), hasNext: visible.length > offset + pageSize }
    }
  }
  return null
}

/** Own the submission latch outside React's asynchronous state updates. Keep
 * successful submissions latched until the parent refreshes/unmounts controls. */
export function createLifecycleSubmission(api = documentsApi) {
  let locked = false
  return async (action, documentId) => {
    if (locked) return null
    const method = { trash: 'trashDocument', restore: 'restoreDocument', remove: 'permanentlyRemoveDocument' }[action]
    if (!method) throw new Error('Unsupported lifecycle action')
    locked = true
    try {
      const payload = await api[method](documentId)
      if (!payload?.document || payload.document.id !== documentId) throw new Error('Unexpected lifecycle response')
      return payload.document
    } catch (error) {
      locked = false
      throw error
    }
  }
}
