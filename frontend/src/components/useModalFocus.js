import { useEffect, useRef } from 'react'

const layers = []
let background = null
function syncLayers() {
  layers.forEach((layer, index) => { layer.dialog.inert = index !== layers.length - 1 })
  if (layers.length) {
    if (background.root) background.root.inert = true
    window.document.body.style.overflow = 'hidden'
  } else if (background) {
    if (background.root) background.root.inert = background.inert
    window.document.body.style.overflow = background.overflow
    background = null
  }
}
export default function useModalFocus(ref, { pending, onCancel }) {
  const current = useRef({ pending, onCancel })
  useEffect(() => { current.current = { pending, onCancel } }, [pending, onCancel])
  useEffect(() => {
    const doc = window.document, dialog = ref.current
    if (!dialog) return
    const previousFocus = doc.activeElement
    if (!layers.length) {
      const root = doc.getElementById('root')
      background = { root, inert: root?.inert, overflow: doc.body.style.overflow }
    }
    const layer = { dialog, inert: dialog.inert }
    layers.push(layer)
    syncLayers()
    const focusable = () => [...dialog.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]')].filter(el => el.getClientRects().length)
    const focusFirst = () => (focusable()[0] || dialog).focus()
    focusFirst()
    const handleKey = event => {
      if (layers.at(-1) !== layer) return
      if (event.key === 'Escape') { event.preventDefault(); if (!current.current.pending) current.current.onCancel(); return }
      if (event.key !== 'Tab') return
      const elements = focusable(), first = elements[0], last = elements.at(-1)
      if (!first) { event.preventDefault(); dialog.focus() }
      else if (!dialog.contains(doc.activeElement)) { event.preventDefault(); first.focus() }
      else if (event.shiftKey && doc.activeElement === first) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first.focus() }
    }
    const handleFocus = () => { if (layers.at(-1) === layer && !dialog.contains(doc.activeElement)) focusFirst() }
    doc.addEventListener('keydown', handleKey)
    doc.addEventListener('focusin', handleFocus)
    return () => {
      doc.removeEventListener('keydown', handleKey)
      doc.removeEventListener('focusin', handleFocus)
      const wasTop = layers.at(-1) === layer
      layers.splice(layers.indexOf(layer), 1)
      dialog.inert = layer.inert
      syncLayers()
      if (wasTop && previousFocus?.isConnected && !previousFocus.closest('[inert]')) previousFocus.focus()

    }
  }, [ref])
}
