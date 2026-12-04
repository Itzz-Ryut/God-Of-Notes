import ActionMenu from '../../components/ActionMenu.jsx'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { LifecycleConfirmation } from '../documents/DocumentLifecycleActions.jsx'
import { createWorkspaceSubmission, workspaceActionError, workspaceLifecycleActions, workspaceLifecycleCopy } from './workspaceLifecycle.js'

export function WorkspaceAction({ action, workspaceId, documentId, title, disabled = false, onCompleted, onRefresh }) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [completed, setCompleted] = useState(false)
  const [error, setError] = useState('')
  const [submit] = useState(() => createWorkspaceSubmission())
  const busy = useRef(false), mounted = useRef(true)
  const copy = workspaceLifecycleCopy[action]
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const confirm = async () => {
    if (busy.current || disabled || completed) return
    busy.current = true; setPending(true); setError('')
    let succeeded = false
    try {
      const result = await submit(action, workspaceId, documentId)
      if (!result || !mounted.current) return
      succeeded = true
      setCompleted(true)
      await onCompleted(copy.success, result, action)
    } catch (failure) {
      if (mounted.current) setError(succeeded
        ? 'The action completed, but the refresh failed. Refresh again without repeating the action.'
        : workspaceActionError(failure))
    } finally {
      busy.current = false
      if (mounted.current) setPending(false)
    }
  }

  return <>
    <button type="button" className="btn btn-secondary" disabled={disabled || pending || completed}
      aria-label={`${copy.label}: ${title}`} onClick={(event) => { const menu = event.currentTarget.closest('details'); if (menu) { menu.open = false; menu.querySelector('summary').focus() } setOpen(true); setError('') }}>{copy.label}</button>
    {open && createPortal(<LifecycleConfirmation copy={copy} title={title} pending={pending}
      completed={completed} error={error} onConfirm={confirm} onRefresh={onRefresh}
      onCancel={() => { if (!busy.current) setOpen(false) }} />, window.document.body)}
  </>
}

export default function WorkspaceLifecycleActions({ workspace, userId, disabled, onCompleted, onRefresh }) {
  const actions = workspaceLifecycleActions(workspace, userId)
  if (!actions.length) return null
  return <div className="documents-actions lifecycle-actions" aria-label="Workspace lifecycle actions">
    <ActionMenu label={`Workspace actions: ${workspace.name}`}>
    {actions.map((action) => <WorkspaceAction key={`${workspace.id}:${workspace.workspaceState}:${workspace.updatedAt}:${action}`}
      action={action} workspaceId={workspace.id} title={workspace.name} disabled={disabled}
      onCompleted={onCompleted} onRefresh={onRefresh} />)}
    </ActionMenu>
  </div>
}
