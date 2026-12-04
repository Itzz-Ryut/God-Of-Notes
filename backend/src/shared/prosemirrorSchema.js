import { Schema } from 'prosemirror-model'
import { schema as basicSchema } from 'prosemirror-schema-basic'
import { addListNodes } from 'prosemirror-schema-list'

const strikeMark = {
  parseDOM: [{ tag: 's' }, { tag: 'del' }, { tag: 'strike' }],
  toDOM: () => ['s', 0],
}

const underlineMark = {
  parseDOM: [{ tag: 'u' }],
  toDOM: () => ['u', 0],
}

export const editorSchema = new Schema({
  nodes: addListNodes(basicSchema.spec.nodes, 'paragraph block*', 'block'),
  marks: {
    link: basicSchema.spec.marks.get('link'),
    em: { parseDOM: [{ tag: 'i' }, { tag: 'em' }], toDOM: () => ['em', 0] },
    strong: { parseDOM: [{ tag: 'b' }, { tag: 'strong' }], toDOM: () => ['strong', 0] },
    strike: strikeMark,
    underline: underlineMark,
    code: basicSchema.spec.marks.get('code'),
  },
})

const NODE_ALIASES = {
  bulletList: 'bullet_list',
  orderedList: 'ordered_list',
  listItem: 'list_item',
  codeBlock: 'code_block',
  horizontalRule: 'horizontal_rule',
  hardBreak: 'hard_break',
}

const NODE_CANONICAL = {
  bullet_list: 'bulletList',
  ordered_list: 'orderedList',
  list_item: 'listItem',
  code_block: 'codeBlock',
  horizontal_rule: 'horizontalRule',
  hard_break: 'hardBreak',
}

const MARK_ALIASES = { bold: 'strong', italic: 'em' }
const MARK_CANONICAL = { strong: 'bold', em: 'italic' }

export { NODE_ALIASES, NODE_CANONICAL, MARK_ALIASES, MARK_CANONICAL }

// Fail closed: unsupported structure must never be silently flattened by collaboration.
export function strictContent(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw new Error('Unsupported document content')
  let raw = content
  if (Object.keys(content).length === 0) raw = { type: 'doc', content: [{ type: 'paragraph' }] }
  if (content.version === 1 && Array.isArray(content.blocks)) {
    if (Object.keys(content).some(k => !['version', 'blocks'].includes(k))) throw new Error('Unsupported legacy metadata')
    raw = { type: 'doc', content: content.blocks.map(b => {
      if (!b || !['paragraph', 'code_block', 'codeBlock'].includes(b.type) || typeof b.text !== 'string' || Object.keys(b).some(k => !['type', 'text'].includes(k))) throw new Error('Unsupported legacy block; original content retained')
      return { type: b.type, ...(b.text ? { content: [{ type: 'text', text: b.text }] } : {}) }
    }) }
    if (!raw.content.length) raw.content.push({ type: 'paragraph' })
  }
  const map = (n, mark = false) => {
    if (!n || typeof n !== 'object' || Array.isArray(n)) throw new Error('Invalid content node')
    const allowed = mark ? ['type', 'attrs'] : ['type', 'attrs', 'content', 'marks', 'text']
    if (Object.keys(n).some(k => !allowed.includes(k))) throw new Error('Unsupported content metadata')
    const type = (mark ? MARK_ALIASES : NODE_ALIASES)[n.type] ?? n.type
    const spec = (mark ? editorSchema.marks : editorSchema.nodes)[type]
    if (!spec) throw new Error('Unsupported content type: ' + type)
    if (n.attrs && (typeof n.attrs !== 'object' || Array.isArray(n.attrs) || Object.keys(n.attrs).some(k => !(k in spec.attrs)))) throw new Error('Unsupported content attributes')
    const out = { ...n, type }
    if (n.content !== undefined) {
      if (!Array.isArray(n.content)) throw new Error('Invalid children')
      out.content = n.content.map(c => map(c))
    }
    if (n.marks !== undefined) {
      if (!Array.isArray(n.marks)) throw new Error('Invalid marks')
      out.marks = n.marks.map(m => map(m, true))
    }
    return out
  }
  const json = map(raw)
  if (json.type !== 'doc') throw new Error('Document root required')
  const node = editorSchema.nodeFromJSON(json)
  node.check()
  return JSON.parse(JSON.stringify(node.toJSON()))
}
