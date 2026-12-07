import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Link } from 'react-router-dom'
import { Bold, Italic, Strikethrough, Underline, Code, SquareCode, Pilcrow, Heading2, Quote, List, ListOrdered, Outdent, ChevronDown, ChevronUp, Check, Clock, LoaderCircle, TriangleAlert } from 'lucide-react'
import { EditorState } from 'prosemirror-state'
import { EditorView } from 'prosemirror-view'
import { keymap } from 'prosemirror-keymap'
import { ySyncPlugin, ySyncPluginKey, yUndoPlugin, undo, redo } from 'y-prosemirror'
import { useDocumentCollaboration } from '../../lib/collab/useDocumentCollaboration.js'
import { presenceKey, presencePlugin, positionCoordinates } from '../../lib/collab/presence.js'
import { baseKeymap } from 'prosemirror-commands'
import { wrapIn, setBlockType, toggleMark, lift, exitCode, splitBlockAs, splitBlockKeepMarks, liftEmptyBlock, newlineInCode } from 'prosemirror-commands'
import { wrapInList, sinkListItem, liftListItem, splitListItem } from 'prosemirror-schema-list'
import { inputRules, wrappingInputRule, textblockTypeInputRule, smartQuotes, emDash, ellipsis } from 'prosemirror-inputrules'
import { documentsApi } from './documents.api.js'
import { TitleAutosave } from './titleAutosave.js'
import TitleNavigationGuard from './TitleNavigationGuard.jsx'
import SharePanel from '../authorization/SharePanel.jsx'
import { useAuth } from '../auth/auth.context.jsx'
import DocumentLifecycleActions, { LifecycleConfirmation } from './DocumentLifecycleActions.jsx'
import { canEditDocument, isDocumentOwner } from './documentLifecycle.js'
import { editorSchema, normalizeStoredContent, strictContent } from './prosemirrorSchema.js'

const TITLE_MAX = 255
const TOOLBAR_VISIBILITY_KEY = 'god-notes:formatting-toolbar-visible'
const TOOL_ICONS = {
  Bold, Italic, Strike: Strikethrough, Underline, Code, 'Code block': SquareCode,
  Paragraph: Pilcrow, Heading: Heading2, Quote, Bullets: List, Numbered: ListOrdered, Lift: Outdent,
}

function buildInputRules(schema) {
  const rules = [...smartQuotes.concat(emDash, ellipsis)]
  rules.push(wrappingInputRule(/^\s*>\s$/, schema.nodes.blockquote))
  rules.push(wrappingInputRule(/^\s*([-+*])\s$/, schema.nodes.bullet_list))
  rules.push(wrappingInputRule(/^(\d+)\.\s$/, schema.nodes.ordered_list, (m) => ({ order: Number(m[1]) })))
  rules.push(textblockTypeInputRule(/^```$/, schema.nodes.code_block))
  for (let level = 1; level <= 6; level += 1) {
    const re = new RegExp(`^(#{1,${level}})\\s$`)
    rules.push(textblockTypeInputRule(re, schema.nodes.heading, () => ({ level })))
  }
  return inputRules({ rules })
}

function splitHeading(state, dispatch, view) {
  const { $head, $anchor } = state.selection
  if (!$head.sameParent($anchor)) return false
  if ($head.parent.type.name !== 'heading') return false
  const text = $head.parent.textContent || ''
  const offset = $head.pos - $head.start()
  const before = text.slice(0, offset)
  // Non-empty heading: split into new heading of same level (preserve formatting)
  if (before.trim().length > 0) {
    const level = $head.parent.attrs.level || 2
    const splitNode = () => ({ type: editorSchema.nodes.heading, attrs: { level } })
    // Use splitBlockAs (imported at the top of this ESM module) to force a
    // heading node of the same level for the new block; preserves inline marks.
    return splitBlockAs(splitNode)(state, dispatch, view)
  }
  // Empty heading: let base chain handle exit to paragraph (standard behavior)
  return false
}

export function enterInEditor(state, dispatch, view) {
  // Code block: Enter must insert a newline inside the block (even when the
  // block is empty). This custom Enter binding shadows baseKeymap's Enter
  // chain (`newlineInCode`, `createParagraphNear`, `liftEmptyBlock`,
  // `splitBlock`), so `newlineInCode` has to run first here — otherwise the
  // generic split below would exit the code block after a single line.
  // `Mod-Enter: exitCode` remains the explicit way out of a code block.
  if (newlineInCode(state, dispatch, view)) return true
  // Heading non-empty: keep heading level
  if (splitHeading(state, dispatch, view)) return true
  // Otherwise standard list/paragraph/code behavior
  if (splitListItem(editorSchema.nodes.list_item)(state, dispatch, view)) return true
  const { $head, $anchor } = state.selection
  // Empty list item that splitListItem could not split (e.g. the final item of
  // a list nested in a blockquote): lift the empty block out of the list so
  // pressing Enter exits the list instead of staying trapped in it.
  if ($head.node(-1) && $head.node(-1).type.name === 'list_item' && $head.parent.content.size === 0) {
    if (liftEmptyBlock(state, dispatch, view)) return true
  }
  // Empty paragraph directly inside a blockquote: lift it out of the quote so
  // pressing Enter exits the blockquote instead of splitting the empty paragraph
  // inside it. NOTE: `liftEmptyBlock` alone is NOT enough here: for an empty
  // textblock that is NOT the last child of its parent it first *splits* the
  // parent (line 383-390 of prosemirror-commands), which would just duplicate
  // the empty paragraph inside the quote. Use `lift` (unconditional blockRange
  // lift) so Enter reliably moves the empty paragraph out after the quote.
  if ($head.node(-1) && $head.node(-1).type.name === 'blockquote' && $head.parent.type.name === 'paragraph' && $head.parent.content.size === 0) {
    if (lift(state, dispatch, view)) return true
    if (liftEmptyBlock(state, dispatch, view)) return true
  }
  if ($head.parent.type.spec.code && $head.sameParent($anchor)) {
    const text = $head.parent.textContent || ''
    const offset = $head.pos - $head.start()
    const before = text.slice(0, offset)
    const lastNL = before.lastIndexOf('\n')
    const lineStart = lastNL >= 0 ? lastNL + 1 : 0
    const lineContent = text.slice(lineStart, offset)
    if (lineContent.trim() === '' && (lastNL >= 0 || offset > 0)) {
      return exitCode(state, dispatch, view)
    }
  }
  return splitBlockKeepMarks(state, dispatch, view)
}

function runCommand(viewRef, command) {
  const view = viewRef.current
  if (!view) return
  view.focus()
  command(view.state, view.dispatch, view)
}

/**
 * DocumentEditor (F5.2) — ProseMirror editing + explicit PATCH save.
 * Effective access comes from GET; PATCH remains authoritative at save time.
 */
function DocumentEditor({ document, onLifecycleCompleted, onRefresh }) {
  const { user } = useAuth()
  const collaboration = useDocumentCollaboration(document?.id, user?.id)
  const [recoveryAction, setRecoveryAction] = useState(null)
  const [lifecycleActive, setLifecycleActive] = useState(false)
  const baseContent = useMemo(
    () => { try { return strictContent(document?.content ?? {}) } catch { return normalizeStoredContent(document?.content) } },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [document?.id],
  )
  const initialDocNode = useMemo(() => editorSchema.nodeFromJSON(baseContent), [baseContent])

  const [titleAutosave] = useState(() => {
    let storage
    try { storage = globalThis.sessionStorage } catch { /* tab memory fallback */ }
    return new TitleAutosave({ document, userId: user?.id, storage,
      update: payload => documentsApi.updateDocument(document.id, payload, { signal: AbortSignal.timeout(12000) }),
      read: () => documentsApi.getDocument(document.id, { signal: AbortSignal.timeout(12000) }),
    })
  })
  const titleState = useSyncExternalStore(titleAutosave.subscribe, titleAutosave.getSnapshot, titleAutosave.getSnapshot)
  const title = titleState.draft
  const isSaving = titleState.busy
  const forbidden = titleState.denied
  const titleError = titleState.status === 'validation' ? titleState.message : ''
  const [saveError, setSaveError] = useState('')
  useEffect(() => { titleAutosave.start(); return () => titleAutosave.stop() }, [titleAutosave])
  useEffect(() => { titleAutosave.receive(collaboration.titleMetadata) }, [titleAutosave, collaboration.titleMetadata])
  const isOwner = isDocumentOwner(document, user?.id)
  const isEditable = canEditDocument(document) && !forbidden && collaboration.capability !== 'VIEW'
  const editEnabled = isEditable && !lifecycleActive && !!collaboration.ydoc && ['saved', 'unsaved'].includes(collaboration.phase)
  useEffect(() => {
    titleAutosave.setAllowed(isEditable && !lifecycleActive && collaboration.capability === 'EDIT' && ['saved', 'unsaved'].includes(collaboration.phase))
  }, [titleAutosave, isEditable, lifecycleActive, collaboration.capability, collaboration.phase])
  const editEnabledRef = useRef(editEnabled)
  editEnabledRef.current = editEnabled
  const [shareOpen, setShareOpen] = useState(false)

  const mountRef = useRef(null)
  const viewRef = useRef(null)
  const [toolbarState, setToolbarState] = useState({ marks: {}, block: null, blockHasAttr: null })
  const [toolbarVisible, setToolbarVisible] = useState(() => {
    try { return globalThis.localStorage?.getItem(TOOLBAR_VISIBILITY_KEY) !== 'false' }
    catch { return true }
  })
  const [focusedTool, setFocusedTool] = useState('Bold')

  const toggleToolbar = () => {
    const visible = !toolbarVisible
    setToolbarVisible(visible)
    try { globalThis.localStorage?.setItem(TOOLBAR_VISIBILITY_KEY, String(visible)) }
    catch { /* Storage restrictions must not prevent formatting. */ }
  }

  const navigateToolbar = (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const buttons = [...event.currentTarget.querySelectorAll('button:not(:disabled)')]
    if (!buttons.length) return
    const current = buttons.indexOf(event.target)
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (current + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
    event.preventDefault()
    buttons[index].focus()
    buttons[index].scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  const deriveBlock = ($from) => {
    // Inspect from deepest block outward. Containers (list/quote/heading/code)
    // take precedence over an inner paragraph so the toolbar reflects the real
    // surrounding structure (a paragraph inside a blockquote is still "quote").
    // Paragraph is only used as a fallback when no container wraps the cursor.
    let paragraphFallback = null
    for (let d = $from.depth; d >= 1; d--) {
      const node = $from.node(d)
      const name = node.type.name
      if (name === 'bullet_list' || name === 'ordered_list') return { block: name, attr: null }
      if (name === 'blockquote') return { block: 'blockquote', attr: null }
      if (name === 'code_block') return { block: 'code_block', attr: null }
      if (name === 'heading') return { block: 'heading', attr: node.attrs.level || 2 }
      if (name === 'paragraph' && paragraphFallback === null) {
        paragraphFallback = { block: 'paragraph', attr: null }
      }
    }
    return paragraphFallback || { block: 'paragraph', attr: null }
  }

  const deriveState = (state) => {
    const sel = state.selection
    const hasMark = (type) => {
      if (sel.empty) {
        const stored = state.storedMarks || sel.$from.marks()
        return !!(stored && stored.some((m) => m.type.name === type))
      }
      let all = true, some = false
      sel.ranges.forEach((r) => {
        state.doc.nodesBetween(r.$from.pos, r.$to.pos, (node) => {
          if (node.isText && node.marks) {
            const has = node.marks.some((m) => m.type.name === type)
            if (has) some = true
            else all = false
          }
        })
      })
      return all ? true : (some ? 'mixed' : false)
    }
    const $from = sel.$from
    const blockInfo = deriveBlock($from)
    return {
      marks: {
        strong: hasMark('strong') === true,
        em: hasMark('em') === true,
        strike: hasMark('strike') === true,
        underline: hasMark('underline') === true,
        code: hasMark('code') === true,
      },
      block: blockInfo.block,
      blockHasAttr: blockInfo.attr,
    }
  }

  useEffect(() => {
    if (!mountRef.current) return undefined
    const currentSession = collaboration.session.current
    const state = EditorState.create({
      doc: initialDocNode,
      schema: editorSchema,
      plugins: [
        buildInputRules(editorSchema),
        keymap({
          'Mod-z': undo,
          'Mod-y': redo,
          'Mod-Shift-z': redo,
          Enter: enterInEditor,
          'Mod-Enter': exitCode,
          Tab: sinkListItem(editorSchema.nodes.list_item),
          'Shift-Tab': liftListItem(editorSchema.nodes.list_item),
        }),
        keymap(baseKeymap),
        ...(collaboration.ydoc ? [ySyncPlugin(collaboration.ydoc.getXmlFragment('prosemirror')), yUndoPlugin()] : []),
        presencePlugin(user?.id),
      ],
    })
    const view = new EditorView(mountRef.current, {
      state,
      editable: () => editEnabledRef.current,
      dispatchTransaction(tr) {
        if (tr.docChanged && !editEnabledRef.current && !tr.getMeta(ySyncPluginKey) && !tr.getMeta('explicitDraftRecovery')) return
        const next = this.state.apply(tr)
        this.updateState(next)
        // Live toolbar state update on every transaction (typing, selection, undo)
        setToolbarState(deriveState(next))
        if (tr.selectionSet && !tr.getMeta(ySyncPluginKey)) {
          const start = positionCoordinates(next.doc, next.selection.from)
          const end = positionCoordinates(next.doc, next.selection.to)
          collaboration.session.current?.cursor({ cursorPosition: end, selectionRange: next.selection.empty ? null : {
            startBlockIndex: start.blockIndex, startOffset: start.textOffset, endBlockIndex: end.blockIndex, endOffset: end.textOffset,
          } })
        }
      },
    })
    const init = deriveState(view.state)
    setToolbarState({ marks: init.marks, block: init.block, blockHasAttr: init.blockHasAttr })
    viewRef.current = view
    return () => {
      view.destroy()
      currentSession?.releaseDocument(collaboration.ydoc)
      viewRef.current = null
    }
  }, [initialDocNode, document?.id, collaboration.ydoc, collaboration.session, user?.id])

  useEffect(() => {
    const view = viewRef.current
    if (view) view.dispatch(view.state.tr.setMeta(presenceKey, collaboration.participants))
  }, [collaboration.participants, collaboration.ydoc])

  useEffect(() => {
    viewRef.current?.setProps({ editable: () => editEnabledRef.current })
  }, [editEnabled])

  const isDirty = titleState.unresolved || collaboration.pendingCount > 0 || !!collaboration.recovery

  useEffect(() => {
    if (!isDirty) return undefined
    const handler = (e) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [isDirty])

  const marks = editorSchema.marks
  const nodes = editorSchema.nodes
  const groups = [
    ['Text formatting', [
      ['Bold', () => runCommand(viewRef, toggleMark(marks.strong))],
      ['Italic', () => runCommand(viewRef, toggleMark(marks.em))],
      ['Strike', () => runCommand(viewRef, toggleMark(marks.strike))],
      ['Underline', () => runCommand(viewRef, toggleMark(marks.underline))],
    ]],
    ['Code', [
      ['Code', () => runCommand(viewRef, toggleMark(marks.code))],
      ['Code block', () => runCommand(viewRef, setBlockType(nodes.code_block))],
    ]],
    ['Blocks / headings', [
      ['Paragraph', () => runCommand(viewRef, setBlockType(nodes.paragraph))],
      ['Heading', () => runCommand(viewRef, setBlockType(nodes.heading, { level: 2 }))],
      ['Quote', () => runCommand(viewRef, wrapIn(nodes.blockquote))],
    ]],
    ['Lists', [
      ['Bullets', () => runCommand(viewRef, wrapInList(nodes.bullet_list))],
      ['Numbered', () => runCommand(viewRef, wrapInList(nodes.ordered_list))],
    ]],
    ['Structure', [
      ['Lift', () => runCommand(viewRef, lift)],
    ]],
  ]

  return (
    <section className="document-editor" aria-label="Document editor">
      <div className="document-editor-header">
      <div className="document-editor-header-top">
        <nav className="document-breadcrumb" aria-label="Document breadcrumb">
          <Link to="/documents">Documents</Link>
          <span aria-hidden="true">/</span>
          <span aria-current="page">Document</span>
        </nav>
        <div className="document-collaborators" role="list" aria-label="Collaborators present">
          {collaboration.participants.map((participant) => (
            <span key={participant.userId} role="listitem" className="document-collaborator"
              aria-label={participant.username} title={participant.username}
              style={{ '--collaborator-color': participant.identityColor }}>
              <span aria-hidden="true">{participant.username.slice(0, 2).toUpperCase()}</span>
            </span>
          ))}
        </div>
        <div className="document-savebar">
          {isOwner && document.documentState === 'ACTIVE' && !lifecycleActive && (
            <button type="button" className="btn btn-secondary document-share-trigger"
              onClick={() => setShareOpen(true)} aria-label="Share document">Share</button>
          )}
        </div>
        <DocumentLifecycleActions document={document} userId={user?.id} disabled={isSaving}
          dirty={isDirty} onCompleted={(...args) => { titleAutosave.useServer(); onLifecycleCompleted?.(...args) }} onRefresh={onRefresh} onActiveChange={setLifecycleActive} />
      </div>
        <div className="document-meta" aria-label="Document lifecycle">
          {document.documentState === 'OWNER_TRASHED' && <span className="document-state">In owner trash</span>}
          {document.ownerId === null && <span className="document-state">Workspace-managed (no personal owner)</span>}
          {!isEditable && <span className="document-access">Read-only</span>}
          {document.documentState === 'OWNER_TRASHED' && isEditable && <span>Editing through workspace access</span>}
        </div>
        <div className="document-title-row">
        <label className="document-title-field">
        <input
          id="document-title"
          name="documentTitle"
          className="document-title-input"
          type="text"
          aria-label="Document title"
          value={title}
          maxLength={TITLE_MAX + 20}
          readOnly={!isEditable || lifecycleActive}
          onChange={(event) => titleAutosave.edit(event.target.value)}
          onBlur={() => { void titleAutosave.flush() }}
          aria-invalid={titleError ? 'true' : undefined}
          aria-describedby={titleError ? 'document-title-error' : undefined}
        />
      </label>
      <div className="document-title-status">
        <span role="status" aria-live="polite" title={titleState.message || 'Title and content persistence'}>
          {titleState.busy ? <LoaderCircle size={14} aria-hidden="true" />
            : titleState.status === 'saved' && collaboration.phase === 'saved' ? <Check size={14} aria-hidden="true" />
            : ['error', 'validation', 'uncertain', 'conflict', 'recovery'].includes(titleState.status) ? <TriangleAlert size={14} aria-hidden="true" /> : <Clock size={14} aria-hidden="true" />}
          {titleState.busy ? 'Saving…' : titleState.status === 'saved' ? (collaboration.phase === 'saved' ? 'Saved' : collaboration.phase === 'unsaved' ? 'Pending' : collaboration.phase.replaceAll('-', ' '))
            : titleState.status === 'pending' ? 'Pending' : titleState.status === 'conflict' ? 'Title conflict' : 'Title not saved'}
        </span>
        {titleState.message && <span id="document-title-error" className="document-field-error" role="alert">{titleState.message}</span>}
        {titleState.status === 'conflict' && <span className="document-remote-title">Server title: {titleState.server.title}</span>}
        {titleState.unresolved && !titleState.busy && ['error', 'uncertain', 'recovery', 'conflict'].includes(titleState.status) && <>
          <button type="button" className="document-title-action" disabled={!titleState.allowed || titleState.denied}
            onClick={() => { void titleAutosave.retry(titleState.status === 'conflict') }}>{titleState.status === 'conflict' ? 'Keep my title' : 'Retry title'}</button>
          <button type="button" className="document-title-action" onClick={() => titleAutosave.useServer()}>Use saved title</button>
          {titleState.denied && <button type="button" className="document-title-action" onClick={onRefresh}>Recheck access</button>}
        </>}
      </div>
      </div>
      <div className="document-save-hint" role="status" aria-live="polite">
        {collaboration.message && <p>{collaboration.message}</p>}
        {collaboration.outcome === 'retryable' && <button className="btn btn-secondary" type="button" onClick={() => collaboration.session.current?.retry()}>Retry unsaved update</button>}
        {['recovery-required', 'reconnecting'].includes(collaboration.phase) && <button className="btn btn-secondary" type="button" onClick={() => collaboration.session.current?.reconnect()}>Reconnect and recheck access</button>}
        {collaboration.recovery && <>
          <p>A recoverable draft is retained separately from the server document. Uncertain edits may already be committed. Compare before restoring.</p>
          <details><summary>View retained draft JSON</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(collaboration.recovery.content, null, 2)}</pre></details>
          <a className="btn btn-secondary" download={`document-${document.id}-recovery.json`} href={`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(collaboration.recovery.content))}`}>Export recoverable draft</a>
          <button className="btn btn-secondary" type="button" disabled={!isEditable || !collaboration.ydoc || collaboration.pendingCount > 0 || collaboration.phase !== 'recovery-required'} onClick={() => setRecoveryAction('restore')}>Restore draft as a new edit</button>
          <button className="btn btn-secondary" type="button" disabled={collaboration.pendingCount > 0} onClick={() => setRecoveryAction('discard')}>Discard retained draft</button>
        </>}
      </div>
      {recoveryAction && <LifecycleConfirmation title={title} pending={false}
        copy={{ label: recoveryAction === 'restore' ? 'Replace server content with retained draft' : 'Discard retained draft', description: recoveryAction === 'restore' ? 'This submits the retained content as a new edit, replacing the displayed document. Some uncertain changes may already be saved. Compare and export both versions first.' : 'This permanently removes the retained draft from this browser tab. Export it first if you need a copy.' }}
        onCancel={() => setRecoveryAction(null)} onConfirm={() => {
          const current = collaboration.session.current
          const draft = current?.state.recovery
          if (!current || current.pending.length || !draft) return
          if (recoveryAction === 'restore' && (!isEditable || current.state.capability !== 'EDIT' || !current.socket.connected)) return
          let node
          if (recoveryAction === 'restore') {
            try { node = editorSchema.nodeFromJSON(strictContent(draft.content)) }
            catch {
              setSaveError('The retained draft cannot be safely restored with this editor. Export it; the draft remains retained.')
              setRecoveryAction(null)
              return
            }
            if (!viewRef.current) return
          }
          current.discardRecovery()
          if (recoveryAction === 'restore' && viewRef.current) {
            const view = viewRef.current
            view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, node.content).setMeta('explicitDraftRecovery', true))
          }
          setRecoveryAction(null)
        }} />}
      {saveError ? (
        <p className="document-save-error" role="alert">
          {saveError}
        </p>
      ) : null}
      {forbidden ? <p className="document-save-hint">Read access does not imply save access — the server decides.</p> : null}
      </div>
      {isEditable && (
        <div className="document-toolbar-dock">
        <div id="document-formatting-toolbar" className="document-toolbar" role="toolbar" aria-label="Formatting"
          aria-orientation="horizontal" hidden={!toolbarVisible} onKeyDown={navigateToolbar}>
          {groups.map(([sectionLabel, items]) => (
            <div key={sectionLabel} className="document-toolbar-section" role="group" aria-label={sectionLabel}>
              {items.map(([toolLabel, fn]) => {
                let active = false; let ariaPressed = 'false'
                if (toolLabel === 'Bold') { active = toolbarState.marks.strong === true; ariaPressed = active ? 'true' : 'false' }
                else if (toolLabel === 'Italic') { active = toolbarState.marks.em === true; ariaPressed = active ? 'true' : 'false' }
                else if (toolLabel === 'Strike') { active = toolbarState.marks.strike === true; ariaPressed = active ? 'true' : 'false' }
                else if (toolLabel === 'Underline') { active = toolbarState.marks.underline === true; ariaPressed = active ? 'true' : 'false' }
                else if (toolLabel === 'Code') { active = toolbarState.marks.code === true; ariaPressed = active ? 'true' : 'false' }
                else if (toolLabel === 'Paragraph') { active = toolbarState.block === 'paragraph'; ariaPressed = active ? 'true' : 'false' }
                else if (toolLabel === 'Heading') { active = toolbarState.block === 'heading'; ariaPressed = active ? 'true' : 'false' }
                else if (toolLabel === 'Bullets') { active = toolbarState.block === 'bullet_list'; ariaPressed = active ? 'true' : 'false' }
                else if (toolLabel === 'Numbered') { active = toolbarState.block === 'ordered_list'; ariaPressed = active ? 'true' : 'false' }
                else if (toolLabel === 'Quote') { active = toolbarState.block === 'blockquote'; ariaPressed = active ? 'true' : 'false' }
                else if (toolLabel === 'Code block') { active = toolbarState.block === 'code_block'; ariaPressed = active ? 'true' : 'false' }
                const cls = active ? 'document-toolbar-button document-toolbar-button-active' : 'document-toolbar-button'
                const Icon = TOOL_ICONS[toolLabel]
                return (
                  <button key={toolLabel} type="button" className={cls}
                    onPointerDown={(e) => { e.preventDefault() }}
                    onFocus={() => setFocusedTool(toolLabel)} tabIndex={focusedTool === toolLabel ? 0 : -1}
                    onClick={fn} disabled={!editEnabled} aria-pressed={toolLabel === 'Lift' ? undefined : ariaPressed}
                    aria-label={toolLabel} title={toolLabel}>
                    <Icon size={18} aria-hidden="true" />
                  </button>
                )
              })}
            </div>
          ))}
        </div>
        <button type="button" className="document-toolbar-toggle"
          aria-label={toolbarVisible ? 'Hide formatting toolbar' : 'Show formatting toolbar'}
          title={toolbarVisible ? 'Hide formatting toolbar' : 'Show formatting toolbar'}
          aria-expanded={toolbarVisible} aria-controls="document-formatting-toolbar"
          onPointerDown={(event) => event.preventDefault()} onClick={toggleToolbar}>
          {!toolbarVisible && <span>Formatting</span>}
          {toolbarVisible ? <ChevronUp size={18} aria-hidden="true" /> : <ChevronDown size={18} aria-hidden="true" />}
        </button>
        </div>
      )}
      <TitleNavigationGuard controller={titleAutosave} state={titleState} />
      <div ref={mountRef} className="document-editor-content document-editor-editable" aria-label="Document content" />
      {shareOpen && (
        <SharePanel document={document} onClose={() => setShareOpen(false)} />
      )}
    </section>
  )
}

export default DocumentEditor
