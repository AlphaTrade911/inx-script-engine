// SB whitelist check on the PineTS parser AST (same pinned version as the runtime). Exit 1 if any denied call.
// Usage: node whitelist.mjs <file.pine>...
import fs from 'node:fs'; import { pineToJS } from './dist/pine-ast.mjs';
export const DENY = /^(request\.|ticker\.|alert$|alertcondition$|log\.)/;
const nameOf = (c) => !c ? null : c.type === 'Identifier' ? c.name
  : c.type === 'MemberExpression' ? ((o, p) => (o && p ? `${o}.${p}` : null))(nameOf(c.object), c.property?.name) : null;
const posOf = (c) => c?._pos ?? c?.object?._pos ?? posOf(c?.object);
export function deniedCalls(source) {
  const r = pineToJS(source);
  if (!r.success) { const m = /at (\d+):(\d+)/.exec(String(r.error)); return { ok: false, errors: [{ code: 'syntax', message: String(r.error).slice(0, 200), ...(m ? { line: +m[1], column: +m[2] } : {}) }] }; }
  const errors = []; (function walk(n) { if (!n || typeof n !== 'object') return;
    if (n.type === 'CallExpression') { const name = nameOf(n.callee); if (name && DENY.test(name)) { const [line, column] = String(posOf(n.callee) || '0:0').split(':').map(Number);
      errors.push({ code: 'forbidden_call', message: `${name} is not allowed`, line, column }); } }
    for (const [k, v] of Object.entries(n)) { if (k === 'parent') continue; if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object' && v.type) walk(v); }
  })(r.ast);
  if (r.imports?.length) errors.push({ code: 'forbidden_call', message: 'import is not allowed', line: 1, column: 1 });
  return { ok: errors.length === 0, errors };
}
if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/').replace(/^\/?/, '/')}` || process.argv[1]?.endsWith('whitelist.mjs')) {
  let bad = 0; for (const f of process.argv.slice(2)) { const r = deniedCalls(fs.readFileSync(f, 'utf8')); console.log(f, JSON.stringify(r)); if (!r.ok) bad++; }
  process.exitCode = bad ? 1 : 0;
}
