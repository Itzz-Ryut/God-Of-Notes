import ActionMenu from '../../components/ActionMenu.jsx'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { workspacesApi } from './workspaces.api.js'
import { WorkspaceAction } from './WorkspaceLifecycleActions.jsx'
import { associationActions, canManageAssociations, loadAttachmentCandidates, partitionAssociations, workspaceActionError } from './workspaceLifecycle.js'

export function AssociationList({ heading, documents, workspace, role, userId, disabled, onCompleted, onRefresh }) {
  return <section aria-label={heading}>
    <h3>{heading}</h3>
    {!documents.length && <p>No {heading.toLowerCase()}.</p>}
    <ul className="document-list">
      {documents.map((document) => {
        const actions = associationActions(workspace, role, document, userId)
        const openable = document.associationState === 'ACTIVE' && ['ACTIVE', 'OWNER_TRASHED'].includes(document.documentState)
        return <li key={document.id} className="document-item workspace-association">
          {openable ? <Link className="document-title" to={`/documents/${document.id}`}>{document.title}</Link>
            : <span className="document-title">{document.title}</span>}
          <div className="document-meta">
            <span>{document.associationState === 'ACTIVE' ? 'Active association' : 'Removed association'}</span>
            {document.documentState === 'OWNER_TRASHED' && <span className="document-state">In owner trash; workspace access is independent</span>}
            {document.documentState === 'ORPHANED' && <span className="document-state">Orphaned: explicit adoption required</span>}
            {document.ownerId === null && <span className="document-state">
              {document.documentState === 'ORPHANED' ? 'No personal owner' : 'Workspace-managed (no personal owner)'}
            </span>}
          </div>
          {actions.length > 0 && <ActionMenu label={`Association actions: ${document.title}`}>
            {actions.map((action) => <WorkspaceAction
              key={`${document.id}:${document.documentState}:${document.associationState}:${action}`}
              action={action} workspaceId={workspace.id} documentId={document.id} title={document.title}
              disabled={disabled} onCompleted={onCompleted} onRefresh={onRefresh} />)}
          </ActionMenu>}
        </li>
      })}
    </ul>
  </section>
}

function DocumentAttachmentPicker({ workspace, userId, associations, onCompleted, onCancel, onRefresh }) {
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [selectedId, setSelectedId] = useState('')
  const [result, setResult] = useState(null)
  const [revision, setRevision] = useState(0)
  const key = `${workspace.id}:${search.trim()}:${page}:${revision}`
  const current = result?.key === key ? result : null
  const documents = current?.documents ?? []
  const selected = documents.find((row) => row.id === selectedId)
  const loading = !current

  useEffect(() => {
    let cancelled = false
    const timer = setTimeout(() => {
      loadAttachmentCandidates({ userId, search: search.trim(), page, associations }, { isCancelled: () => cancelled })
        .then((payload) => { if (!cancelled && payload) setResult({ key, ...payload }) })
        .catch((error) => { if (!cancelled) setResult({ key, error }) })
    }, 300)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [key, userId, search, page, associations])

  return <section className="create-document-form workspace-attachment-picker" aria-label="Attach document" aria-busy={loading || undefined}>
    <h3>Attach an active document</h3>
    <p>Only documents you own or can edit are eligible. Existing associations are managed in the lists below.</p>
    <input className="form-input" type="search" aria-label="Search documents to attach" placeholder="Search by title"
      value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); setSelectedId('') }} />
    {loading && <p role="status">Loading eligible documents…</p>}
    {current?.error && <p role="alert">Unable to load eligible documents. Refresh to try again.</p>}
    {current && !current.error && !documents.length && <p>No eligible documents found on this page.</p>}
    <ul className="document-list">
      {documents.map((document) => <li key={document.id}>
        <button type="button" className="document-link" aria-pressed={selectedId === document.id}
          onClick={() => setSelectedId(document.id)}>
          <span className="document-title">{document.title}</span>
          <span>{document.ownerId === userId ? 'Personal owner' : 'Effective editor'}</span>
          {document.ownerId === null && <span>Workspace-managed (no personal owner)</span>}
        </button>
      </li>)}
    </ul>
    <div className="documents-actions lifecycle-actions">
      <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
      {current?.error && <button type="button" className="btn btn-secondary" onClick={() => setRevision((n) => n + 1)}>Retry loading</button>}
      {selected && <WorkspaceAction key={selected.id} action="attachDocument" workspaceId={workspace.id}
        documentId={selected.id} title={selected.title} onCompleted={onCompleted} onRefresh={onRefresh} />}
    </div>
    {(page > 1 || current?.hasNext) && <nav className="documents-pagination" aria-label="Eligible document pages">
      <button type="button" className="btn btn-secondary" disabled={loading || page === 1}
        onClick={() => { setPage((n) => n - 1); setSelectedId('') }}>Previous</button>
      <span>Page {page}</span>
      <button type="button" className="btn btn-secondary" disabled={loading || !current?.hasNext}
        onClick={() => { setPage((n) => n + 1); setSelectedId('') }}>Next</button>
    </nav>}
  </section>
}

export default function WorkspaceDocuments({ workspace, role, userId, onAuthorityRefresh }) {
  const [result, setResult] = useState(null)
  const [revision, setRevision] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const key = `${workspace.id}:${revision}`
  const current = result?.key === key ? result : null
  const loading = !current
  const documents = current?.documents ?? []
  const { active, removed } = partitionAssociations(documents)
  const manager = canManageAssociations(workspace, role)

  useEffect(() => {
    let cancelled = false
    workspacesApi.getWorkspaceDocuments(workspace.id)
      .then((payload) => {
        if (!Array.isArray(payload?.documents)) throw new Error('Unexpected association listing')
        if (!cancelled) setResult({ key, documents: payload.documents })
      })
      .catch((error) => { if (!cancelled) setResult({ key, error }) })
    return () => { cancelled = true }
  }, [key, workspace.id])

  const completed = (message) => {
    setNotice(message); setPickerOpen(false); setRevision((n) => n + 1)
  }
  const refresh = () => {
    setPickerOpen(false); setRevision((n) => n + 1); onAuthorityRefresh?.()
  }

  return <section aria-label="Workspace document associations" aria-busy={loading || undefined}>
    <div className="section-heading"><h2>Documents</h2>
      {manager && current && !current.error && <button type="button" className="btn btn-secondary" disabled={pickerOpen} onClick={() => setPickerOpen(true)}>+ Attach document</button>}
    </div>
    {notice && <p role="status">{notice}</p>}
    {loading && <p role="status">Loading document associations…</p>}
    {current?.error && <>
      <p role="alert">{workspaceActionError(current.error)}</p>
      <button type="button" className="btn btn-secondary" onClick={refresh}>Refresh workspace</button>
    </>}
    {current && !current.error && <>
      {pickerOpen && manager && <DocumentAttachmentPicker workspace={workspace} userId={userId}
        associations={documents} onCompleted={completed} onCancel={() => setPickerOpen(false)} onRefresh={refresh} />}
      <AssociationList heading="Active associations" documents={active} workspace={workspace} role={role}
        userId={userId} onCompleted={completed} onRefresh={refresh} />
      <AssociationList heading="Removed associations" documents={removed} workspace={workspace} role={role}
        userId={userId} onCompleted={completed} onRefresh={refresh} />
      {removed.some((row) => row.documentState === 'ORPHANED') &&
        <p>Orphan recovery requires explicit adoption by this active workspace’s owner. The server verifies historical association and the seven-day deadline.</p>}
    </>}
  </section>
}
