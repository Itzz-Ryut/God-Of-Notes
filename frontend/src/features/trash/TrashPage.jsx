import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useAuth } from '../auth/auth.context.jsx'
import { DocumentListItems } from '../documents/DocumentsPage.jsx'
import { WorkspaceCard } from '../workspaces/WorkspacesPage.jsx'
import { loadTrashPage, parseTrashParams, updateTrashParams } from './trashData.js'

const TABS = [{ id: 'documents', label: 'Documents' }, { id: 'workspaces', label: 'Workspaces' }]

export function TrashTabs({ tab, onChange }) {
  const buttons = useRef([])
  const handleKey = (event, index) => {
    let target
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') target = 1 - index
    else if (event.key === 'Home') target = 0
    else if (event.key === 'End') target = 1
    else return
    event.preventDefault()
    onChange(TABS[target].id)
    buttons.current[target]?.focus()
  }
  return <div className="documents-actions lifecycle-actions" role="tablist" aria-label="Trash categories">
    {TABS.map(({ id, label }, index) => <button key={id} ref={(node) => { buttons.current[index] = node }}
      type="button" role="tab" id={`trash-tab-${id}`} aria-selected={tab === id} aria-controls={`trash-panel-${id}`}
      tabIndex={tab === id ? 0 : -1} className={tab === id ? 'btn btn-primary' : 'btn btn-secondary'}
      onClick={() => onChange(id)} onKeyDown={(event) => handleKey(event, index)}>{label}</button>)}
  </div>
}

export function TrashResults({ tab, userId, result, search, page, onPage, onRefresh, onDocumentCompleted, onWorkspaceCompleted, onClearSearch }) {
  const noun = tab === 'documents' ? 'documents' : 'workspaces'
  if (!result) return <p role="status">Loading trashed {noun}…</p>
  if (result.error) return <>
    <p role="alert">Unable to load your trashed {noun}. Please try again.</p>
    <button type="button" className="btn btn-secondary" onClick={onRefresh}>Try again</button>
  </>
  return <>
    {!result.items.length && <>
      <p>{search ? `No matching ${noun} in your trash.` : `No ${noun} in your trash.`}</p>
      {search && <button type="button" className="btn btn-secondary" onClick={onClearSearch}>Clear search</button>}
    </>}
    {result.items.length > 0 && (tab === 'documents'
      ? <DocumentListItems documents={result.items} userId={userId} onCompleted={onDocumentCompleted} onRefresh={onRefresh} />
      : <ul className="document-list" aria-label="Trashed workspaces">
        {result.items.map((workspace) => <li key={workspace.id} className="document-item">
          <WorkspaceCard workspace={workspace} userId={userId} onCompleted={onWorkspaceCompleted} onRefresh={onRefresh} />
        </li>)}
      </ul>)}
    {(page > 1 || result.hasNext) && <nav className="documents-pagination" aria-label="Trash pages">
      <button type="button" className="btn btn-secondary" disabled={page === 1} onClick={() => onPage(page - 1)}>Previous</button>
      <span className="documents-pagination-status">Page {page}</span>
      <button type="button" className="btn btn-secondary" disabled={!result.hasNext} onClick={() => onPage(page + 1)}>Next</button>
    </nav>}
  </>
}

export default function TrashPage() {
  const { user } = useAuth()
  const [params, setParams] = useSearchParams()
  const { tab, search, rawSearch, page } = parseTrashParams(params)
  const [searchInput, setSearchInput] = useState(rawSearch)
  const [previousSearch, setPreviousSearch] = useState(rawSearch)
  const [result, setResult] = useState(null)
  const [revision, setRevision] = useState(0)
  const [notice, setNotice] = useState('')
  if (previousSearch !== rawSearch) {
    setPreviousSearch(rawSearch)
    setSearchInput(rawSearch)
  }
  const key = `${user?.id}\u0000${tab}\u0000${search}\u0000${page}\u0000${revision}`
  const current = result?.key === key ? result : null

  useEffect(() => {
    let cancelled = false
    loadTrashPage({ userId: user?.id, tab, search, page }, { isCancelled: () => cancelled })
      .then((payload) => { if (!cancelled && payload) setResult({ key, ...payload }) })
      .catch((error) => { if (!cancelled) setResult({ key, error }) })
    return () => { cancelled = true }
  }, [key, user?.id, tab, search, page])

  useEffect(() => {
    const trimmed = searchInput.trim()
    if (trimmed === search) return undefined
    const timer = setTimeout(() => {
      setParams((previous) => updateTrashParams(previous, { search: trimmed, page: 1 }), { replace: true })
    }, 400)
    return () => clearTimeout(timer)
  }, [searchInput, search, setParams])

  const refresh = (message) => {
    if (typeof message === 'string') setNotice(message)
    setRevision((n) => n + 1)
    // A restoration/removal shifts the collection: start at a valid page rather
    // than skipping rows or leaving an empty final page after a successful action.
    setParams((previous) => updateTrashParams(previous, { page: 1 }), { replace: true })
  }

  return <section className="documents-page" aria-busy={!current || undefined}>
    <h1>Trash</h1>
    <p>Manage only documents and workspaces you personally own. Removing personal document ownership does not necessarily delete content retained by workspace associations.</p>
    {notice && <p role="status">{notice}</p>}
    <TrashTabs tab={tab} onChange={(next) => setParams((previous) => updateTrashParams(previous, { tab: next, page: 1 }))} />
    <div className="documents-toolbar">
      <input type="search" className="form-input documents-search" aria-label={`Search trashed ${tab}`} placeholder="Search trash by title or name"
        value={searchInput} onChange={(event) => setSearchInput(event.target.value)} />
    </div>
    <div role="tabpanel" id={`trash-panel-${tab}`} aria-labelledby={`trash-tab-${tab}`}>
      <TrashResults tab={tab} userId={user?.id} result={current} search={search} page={page}
        onPage={(next) => setParams((previous) => updateTrashParams(previous, { page: next }))}
        onRefresh={() => refresh()}
        onClearSearch={() => { setSearchInput(''); setParams((previous) => updateTrashParams(previous, { search: '', page: 1 })) }}
        onDocumentCompleted={(_document, _action, message) => refresh(message)}
        onWorkspaceCompleted={(message) => refresh(message)} />
    </div>
  </section>
}
