import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { createLifecycleSubmission, lifecycleCopy, lifecycleError, personalLifecycleActions } from './documentLifecycle.js'

export function LifecycleConfirmation({ action, copy: confirmationCopy, title, pending, error, completed, dirty, onConfirm, onCancel, onRefresh }) {
  const headingId = useId()
  const detailId = useId()
  const dialogRef = useRef(null)
  const current = useRef(null)
  const copy = confirmationCopy ?? lifecycleCopy[action]

  useEffect(() => { current.current = { pending, onCancel } }, [pending, onCancel])

  useEffect(() => {
    const previousFocus = window.document.activeElement
    const dialog = dialogRef.current
    dialog?.querySelector('button')?.focus()
    const handleKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        if (!current.current.pending) current.current.onCancel()
      }
      if (event.key !== 'Tab') return
      const buttons = [...dialog.querySelectorAll('button:not(:disabled)')]
      if (!buttons.length) { event.preventDefault(); dialog.focus(); return }
      const first = buttons[0], last = buttons[buttons.length - 1]
      if (!dialog.contains(window.document.activeElement)) { event.preventDefault(); first.focus() }
      else if (event.shiftKey && window.document.activeElement === first) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && window.document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    window.document.addEventListener('keydown', handleKey)
    return () => {
      window.document.removeEventListener('keydown', handleKey)
      if (previousFocus?.isConnected) previousFocus.focus()
    }
  }, [])

  return (
    <div className="share-panel-overlay lifecycle-overlay">
      <div className="share-confirm-body lifecycle-dialog" ref={dialogRef} role="alertdialog"
        aria-modal="true" aria-labelledby={headingId} aria-describedby={detailId} tabIndex={-1}
        aria-busy={pending || undefined}>
        <h2 className="share-confirm-text" id={headingId}>{copy.label}?</h2>
        <p className="lifecycle-document-title">{title}</p>
        <p className="share-confirm-detail" id={detailId}>{copy.description}</p>
        {dirty && <p className="share-confirm-detail">You have unsaved changes. Continuing will discard them after the operation succeeds.</p>}
        {completed && <p role="status">{copy.success} Refresh to load current state.</p>}
        {error && <p role="alert">{error}</p>}
        <div className="share-confirm-actions">
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={pending}>Cancel</button>
          {(completed || error) ? (
            <button type="button" className="btn btn-primary" onClick={onRefresh} disabled={pending}>
              {dirty ? 'Refresh and discard unsaved changes' : 'Refresh'}
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={onConfirm} disabled={pending}>
              {pending ? copy.pending : copy.label}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export default function DocumentLifecycleActions({ document, userId, disabled = false, dirty = false, onCompleted, onRefresh, onActiveChange }) {
  const [action, setAction] = useState(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [completed, setCompleted] = useState(false)
  const [submit] = useState(() => createLifecycleSubmission())
  const submitting = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const actions = personalLifecycleActions(document, userId)
  if (!actions.length) return null

  const close = () => {
    if (pending || submitting.current) return
    setAction(null)
    onActiveChange?.(false)
  }
  const confirm = async () => {
    if (submitting.current || pending || disabled || completed) return
    submitting.current = true
    setPending(true)
    setError('')
    try {
      const updated = await submit(action, document.id)
      if (!updated || !mounted.current) return
      setCompleted(true)
      await onCompleted(updated, action, lifecycleCopy[action].success)
    } catch (failure) {
      if (mounted.current) setError(lifecycleError(failure))
    } finally {
      submitting.current = false
      if (mounted.current) setPending(false)
    }
  }

  return (
    <div className="documents-actions lifecycle-actions" aria-label="Personal document actions">
      {actions.map((name) => (
        <button key={name} type="button" className="btn btn-secondary" disabled={disabled || pending || completed}
          aria-label={`${lifecycleCopy[name].label}: ${document.title}`}
          onClick={() => { setAction(name); setError(''); onActiveChange?.(true) }}>
          {lifecycleCopy[name].label}
        </button>
      ))}
      {action && createPortal(<LifecycleConfirmation action={action} title={document.title} pending={pending} error={error}
        completed={completed} dirty={dirty} onConfirm={confirm} onCancel={close} onRefresh={onRefresh} />, window.document.body)}
    </div>
  )
}
