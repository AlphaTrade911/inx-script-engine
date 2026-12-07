// Pine Script v5/v6 highlighting for CodeMirror 6 (StreamLanguage tokenizer). Highlighting only.
// SPDX-License-Identifier: AGPL-3.0-only
import { tags } from '@lezer/highlight'

const KEYWORDS = new Set(['if', 'else', 'for', 'to', 'by', 'in', 'while', 'switch', 'var', 'varip', 'import', 'export',
  'method', 'type', 'enum', 'and', 'or', 'not', 'break', 'continue', 'return', 'const', 'simple', 'series', 'na'])
const TYPES = new Set(['int', 'float', 'bool', 'string', 'color', 'line', 'label', 'box', 'table', 'array', 'matrix', 'map', 'linefill', 'polyline', 'chart.point'])
const NAMESPACES = new Set(['ta', 'math', 'str', 'array', 'matrix', 'map', 'input', 'strategy', 'request', 'color', 'shape',
  'location', 'size', 'plot', 'hline', 'line', 'label', 'box', 'table', 'syminfo', 'timeframe', 'barstate', 'session',
  'display', 'extend', 'position', 'format', 'currency', 'xloc', 'yloc', 'text', 'font', 'order', 'alert', 'log', 'chart', 'ticker', 'runtime', 'scale', 'adjustment', 'dividends', 'earnings', 'splits', 'barmerge'])
const ATOMS = new Set(['true', 'false', 'open', 'high', 'low', 'close', 'volume', 'time', 'bar_index', 'hl2', 'hlc3', 'ohlc4', 'hlcc4', 'last_bar_index'])

export const pineLanguage = {
  name: 'pine',
  startState: () => ({}),
  token(stream) {
    if (stream.eatSpace()) return null
    if (stream.match('//@')) { stream.skipToEnd(); return 'meta' }
    if (stream.match('//')) { stream.skipToEnd(); return 'comment' }
    const ch = stream.peek()
    if (ch === '"' || ch === "'") {
      stream.next()
      let escaped = false, c
      while ((c = stream.next()) != null) {
        if (c === ch && !escaped) break
        escaped = !escaped && c === '\\'
      }
      return 'string'
    }
    if (stream.match(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?\b/)) return 'atom'
    if (stream.match(/^\d+(\.\d+)?([eE][+-]?\d+)?/) || stream.match(/^\.\d+/)) return 'number'
    if (stream.match(/^[A-Za-z_][\w]*/)) {
      const word = stream.current()
      if (KEYWORDS.has(word)) return 'keyword'
      if (TYPES.has(word)) return 'typeName'
      if (ATOMS.has(word)) return 'atom'
      if (NAMESPACES.has(word) && stream.peek() === '.') return 'namespace'
      if (stream.match(/^\s*\(/, false)) return 'function'
      return 'variableName'
    }
    if (stream.match(/^(:=|=>|==|!=|<=|>=|\+=|-=|\*=|\/=|%=|[+\-*/%<>=?:])/)) return 'operator'
    stream.next()
    return null
  },
  languageData: { commentTokens: { line: '//' } },
  tokenTable: { namespace: tags.namespace, function: tags.function(tags.variableName) },
}
