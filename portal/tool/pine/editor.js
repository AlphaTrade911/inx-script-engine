// INX script editor page (pine/editor.html, pine-bridge § 6). CodeMirror 6, edit only: this page
// never evaluates the script. Flutter owns storage, versions, examples, import / export and AI.
//
// Transport, same shape as tv_chart (KlinePost):
//   app → page  web: window.postMessage(JSON) from the same-origin parent; app: window.inxPineEditorReceive(JSON)
//   page → app  web: parent.postMessage(JSON, location.origin);             app: InxPineEditor.postMessage(JSON)
// Every message carries `k` (the frame id from location.hash #k=…).
// SPDX-License-Identifier: AGPL-3.0-only
import * as z from 'zod'
import { EditorState, Compartment, StateEffect, StateField, RangeSetBuilder } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, Decoration } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { StreamLanguage, syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching } from '@codemirror/language'
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search'
import { lintGutter, setDiagnostics } from '@codemirror/lint'
import { tags } from '@lezer/highlight'
import { pineLanguage } from './pine_language.js'

const CODE_LIMIT = 65536
const instance = (/[#&]k=([\w-]+)/.exec(location.hash) || [])[1] || '0'
const native = !!(window.InxPineEditor && typeof window.InxPineEditor.postMessage === 'function')

const short = z.string().max(200)
const Incoming = z.discriminatedUnion('type', [
  z.object({ type: z.literal('editor.setCode'), code: z.string().max(CODE_LIMIT * 2), name: short.optional().nullable(), readOnly: z.boolean().optional() }).passthrough(),
  z.object({ type: z.literal('editor.markErrors'), errors: z.array(z.object({ code: short.optional(), message: short, line: z.number().int().positive().optional(), column: z.number().int().positive().optional() }).passthrough()).max(20) }).passthrough(),
  z.object({ type: z.literal('editor.setTheme'), theme: z.enum(['light', 'dark']) }).passthrough(),
  z.object({ type: z.literal('editor.setLocale'), locale: short }).passthrough(),
])

function post(message) {
  message.k = instance
  const json = JSON.stringify(message)
  if (native) { window.InxPineEditor.postMessage(json); return }
  if (window.parent && window.parent !== window) window.parent.postMessage(json, location.origin)
}

const light = HighlightStyle.define([
  { tag: tags.keyword, color: '#7441B5', fontWeight: '600' },
  { tag: tags.comment, color: '#8A8F98', fontStyle: 'italic' },
  { tag: tags.string, color: '#0B7A4B' },
  { tag: tags.number, color: '#B5541A' },
  { tag: tags.bool, color: '#B5541A' },
  { tag: tags.atom, color: '#B5541A' },
  { tag: tags.namespace, color: '#2962FF' },
  { tag: tags.function(tags.variableName), color: '#2962FF' },
  { tag: tags.typeName, color: '#00897B' },
  { tag: tags.operator, color: '#5C6370' },
  { tag: tags.meta, color: '#8A8F98' },
])
const dark = HighlightStyle.define([
  { tag: tags.keyword, color: '#C792EA', fontWeight: '600' },
  { tag: tags.comment, color: '#7F848E', fontStyle: 'italic' },
  { tag: tags.string, color: '#98C379' },
  { tag: tags.number, color: '#F78C6C' },
  { tag: tags.bool, color: '#F78C6C' },
  { tag: tags.atom, color: '#F78C6C' },
  { tag: tags.namespace, color: '#82AAFF' },
  { tag: tags.function(tags.variableName), color: '#82AAFF' },
  { tag: tags.typeName, color: '#4DD0E1' },
  { tag: tags.operator, color: '#ABB2BF' },
  { tag: tags.meta, color: '#7F848E' },
])

function themeFor(mode) {
  const d = mode === 'dark'
  return [
    EditorView.theme({
      '&': { height: '100%', fontSize: '13px', backgroundColor: d ? '#14161B' : '#FFFFFF', color: d ? '#E6E6E6' : '#1F2329' },
      '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', lineHeight: '1.55' },
      '.cm-gutters': { backgroundColor: d ? '#14161B' : '#FAFAFB', color: d ? '#5C6370' : '#9AA0A6', border: 'none' },
      '.cm-activeLine': { backgroundColor: d ? '#1C1F26' : '#F5F3FA' },
      '.cm-activeLineGutter': { backgroundColor: d ? '#1C1F26' : '#F5F3FA' },
      '.cm-cursor': { borderLeftColor: d ? '#E6E6E6' : '#1F2329' },
      '.inx-error-line': { backgroundColor: d ? 'rgba(239,83,80,0.18)' : 'rgba(239,83,80,0.12)' },
    }, { dark: d }),
    syntaxHighlighting(d ? dark : light),
  ]
}

// Error lines (editor.markErrors): highlighted lines + lint diagnostics at line:column.
const setErrorLines = StateEffect.define()
const errorLines = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes)
    for (const e of tr.effects) if (e.is(setErrorLines)) value = e.value
    return value
  },
  provide: (f) => EditorView.decorations.from(f),
})

const theme = new Compartment(), readOnly = new Compartment()
let savedCode = '', dirty = false, view

function code() { return view.state.doc.toString() }

// editor.changed carries the text as well (extension of pine-bridge § 6):
// Flutter's toolbar (run, save, ask AI, export) works on what is in the editor. Debounced.
let changeTimer = null
function setDirty(next) {
  dirty = next
  clearTimeout(changeTimer)
  changeTimer = setTimeout(() => post({ type: 'editor.changed', dirty, code: code() }), 250)
}

function runKey() { post({ type: 'editor.run', code: code() }); return true }
function saveKey() { post({ type: 'editor.save', code: code() }); return true }

view = new EditorView({
  parent: document.getElementById('editor'),
  state: EditorState.create({
    doc: '',
    extensions: [
      lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(), drawSelection(), history(),
      indentOnInput(), bracketMatching(), highlightSelectionMatches(), lintGutter(), errorLines,
      StreamLanguage.define(pineLanguage),
      keymap.of([
        { key: 'Mod-Enter', run: runKey, preventDefault: true },
        { key: 'Mod-s', run: saveKey, preventDefault: true },
        ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab,
      ]),
      EditorState.tabSize.of(4),
      theme.of(themeFor(matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')),
      readOnly.of(EditorState.readOnly.of(false)),
      EditorView.updateListener.of((u) => {
        if (!u.docChanged) return
        setDirty(code() !== savedCode)
        if (u.transactions.some((t) => t.isUserEvent('input') || t.isUserEvent('delete'))) clearErrors()
      }),
    ],
  }),
})

function clearErrors() {
  view.dispatch(setDiagnostics(view.state, []), { effects: setErrorLines.of(Decoration.none) })
}

function markErrors(errors) {
  const doc = view.state.doc, diagnostics = [], lines = new Set()
  for (const e of errors) {
    if (!e.line || e.line > doc.lines) continue
    const line = doc.line(e.line)
    const from = Math.min(line.to, line.from + Math.max(0, (e.column || 1) - 1))
    diagnostics.push({ from, to: Math.max(from, Math.min(line.to, from + 1)), severity: 'error', message: e.message })
    lines.add(line.from)
  }
  const builder = new RangeSetBuilder()
  for (const from of [...lines].sort((a, b) => a - b)) builder.add(from, from, Decoration.line({ class: 'inx-error-line' }))
  view.dispatch(setDiagnostics(view.state, diagnostics), { effects: setErrorLines.of(builder.finish()) })
  const first = errors.find((e) => e.line && e.line <= doc.lines)
  if (first) view.dispatch({ selection: { anchor: doc.line(first.line).from }, scrollIntoView: true })
}

function receive(json) {
  let message
  try { message = typeof json === 'string' ? JSON.parse(json) : json } catch (e) { return }
  const parsed = Incoming.safeParse(message)
  if (!parsed.success) return
  const m = parsed.data
  switch (m.type) {
    case 'editor.setCode':
      savedCode = m.code
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: m.code },
        effects: readOnly.reconfigure(EditorState.readOnly.of(!!m.readOnly)) })
      clearErrors()
      setDirty(false)
      break
    case 'editor.markErrors': markErrors(m.errors); break
    case 'editor.setTheme':
      document.documentElement.dataset.theme = m.theme
      view.dispatch({ effects: theme.reconfigure(themeFor(m.theme)) })
      break
    case 'editor.setLocale': document.documentElement.lang = m.locale; break
  }
}

window.inxPineEditorReceive = receive
window.addEventListener('message', (event) => {
  if (event.origin !== location.origin || event.source !== window.parent) return
  receive(event.data)
})
post({ type: 'editor.ready', protocol: 1 })
