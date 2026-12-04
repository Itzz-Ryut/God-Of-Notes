import { Plugin, PluginKey } from 'prosemirror-state'
import { Decoration, DecorationSet } from 'prosemirror-view'

export const presenceKey = new PluginKey('realtimePresence')
export function positionCoordinates(doc, pos) {
  const resolved = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)))
  return { blockIndex: resolved.index(0), textOffset: Math.max(0, pos - (resolved.depth ? resolved.start(1) : pos)) }
}
export function coordinatesPosition(doc, blockIndex, offset) {
  if (!Number.isInteger(blockIndex) || !Number.isInteger(offset) || blockIndex < 0 || offset < 0 || blockIndex >= doc.childCount) return null
  let start = 0
  for (let i = 0; i < blockIndex; i++) start += doc.child(i).nodeSize
  return Math.min(start + 1 + offset, start + doc.child(blockIndex).nodeSize - 1, doc.content.size)
}
export function presencePlugin(userId) {
  return new Plugin({
    key: presenceKey,
    state: { init: () => [], apply: (tr, participants) => tr.getMeta(presenceKey) ?? participants },
    props: { decorations(state) {
      const decorations = []
      for (const p of presenceKey.getState(state)) {
        if (p.userId === userId || !p.cursorPosition) continue
        const color = /^#[0-9a-f]{6}$/i.test(p.identityColor) ? p.identityColor : '#777777'
        const pos = coordinatesPosition(state.doc, p.cursorPosition.blockIndex, p.cursorPosition.textOffset)
        if (pos === null) continue
        decorations.push(Decoration.widget(pos, () => {
          const caret = document.createElement('span')
          caret.style.borderLeft = `2px solid ${color}`
          caret.title = p.username ?? 'Collaborator'
          caret.setAttribute('aria-label', `${caret.title} cursor`)
          return caret
        }, { side: 1, key: p.userId }))
        if (p.selectionRange) {
          const r = p.selectionRange
          const a = coordinatesPosition(state.doc, r.startBlockIndex, r.startOffset)
          const b = coordinatesPosition(state.doc, r.endBlockIndex, r.endOffset)
          if (a !== null && b !== null && a !== b) decorations.push(Decoration.inline(Math.min(a, b), Math.max(a, b), { style: `background-color:${color}33` }))
        }
      }
      return DecorationSet.create(state.doc, decorations)
    } },
  })
}
