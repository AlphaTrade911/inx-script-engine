// SB policy: runner limits, the whitelist on PineTS's own Pine AST, and error locating.
// Layers, in order, before anything in the script runs:
//   1. Pine AST whitelist: the shared build (pinets-build/, vendored from contracts/pinets-build: PineTS
//      0.13.1 pineToJS bundled from the package source map, same bytes as the portal build) and its
//      deniedCalls(); plus SB extras below. Native Pine only (//@version=5|6), no library imports.
//   2. PineTS transpile with its ClosedWorldVerifier on the generated JavaScript (host globals,
//      `this`, dynamic keys, prototype-chain property names), then a second namespace check on that
//      generated code.
//   3. Runtime: node --permission child, empty env, heap cap, wall-clock timeout, output cap, no network.
import * as acorn from 'acorn';
import { pineToJS } from './pinets-build/dist/pine-ast.mjs';
import { deniedCalls } from './pinets-build/whitelist.mjs';

export const RUNNER = Object.freeze({
    requestBytes: 4 * 1024 * 1024,   // one framed socket request (5000 bars ~ 0.7 MB)
    outputBytes: 8 * 1024 * 1024,    // child stdout; above this the child is killed (too_large)
    logBytes: 16 * 1024,             // console text kept for diagnostics, never returned to callers
    timeoutMs: 10_000,               // compile + trial run
    // 0.5 CPU / 512 MB container: server + one child (heap + semi-spaces + code) + gVisor sentry accounting
    // must stay under the cgroup limit so that the job's own cap fires first.
    heapMb: 192,
});

// The shared deny list (pinets-build/whitelist.mjs: calls to request.*, ticker.*, alert, alertcondition, log.*, any
// import). SB applies the same list once more to member access as well as calls (same names, no extras).
const DENY = /^(request\.|ticker\.|alert$|alertcondition$|log\.)/;
const DENY_NAMESPACES = new Set(['request', 'ticker', 'log']);

export function error(code, message, line, column) {
    const e = { code, message: String(message).slice(0, 200) };
    if (Number.isInteger(line) && line > 0) e.line = line;
    if (Number.isInteger(column) && column > 0) e.column = column;
    return e;
}

function pos(text) {
    const m = /^(\d+):(\d+)$/.exec(String(text ?? ''));
    return m ? [Number(m[1]), Number(m[2])] : [undefined, undefined];
}

function dotted(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.type === 'Identifier') return node.name;
    if (node.type === 'MemberExpression' && !node.computed) {
        const left = dotted(node.object);
        const right = node.property?.name;
        return left && right ? `${left}.${right}` : null;
    }
    return null;
}

function firstPos(node) {
    for (const n of [node, node?.callee, node?.object, node?.callee?.object, node?.object?.object]) {
        if (n && n._pos) return pos(n._pos);
    }
    return [undefined, undefined];
}

/** Parse with PineTS's parser and apply the whitelist. Returns {version, errors}. */
export function checkPine(source) {
    const parsed = pineToJS(source);
    if (!parsed.success && /version not found/i.test(String(parsed.error))) {
        // Markerless input is PineTS/JavaScript syntax and would run as-is: native Pine only.
        return { version: null, errors: [error('forbidden_call', 'Pine Script version marker required (//@version=5 or 6)', 1, 1)] };
    }
    if (!parsed.success) {
        const message = String(parsed.error ?? 'syntax error');
        const at = /\bat (\d+):(\d+)\b/.exec(message);
        return { version: parsed.version ?? null, errors: [error('syntax', message, at && Number(at[1]), at && Number(at[2]))] };
    }
    if (!(parsed.version >= 5)) {
        return { version: parsed.version ?? null, errors: [error('forbidden_call', 'Pine Script version marker required (//@version=5 or 6)', 1, 1)] };
    }
    const errors = [];
    const reported = new Set();
    for (const e of deniedCalls(source).errors) {
        reported.add(`${e.line}:${e.column}`);
        errors.push(error(e.code, e.message, e.line, e.column));
    }
    const seen = new WeakSet();
    const visit = (node) => {
        if (!node || typeof node !== 'object' || seen.has(node) || errors.length >= 20) return;
        seen.add(node);
        let name = null;
        if (node.type === 'CallExpression') name = dotted(node.callee);
        else if (node.type === 'MemberExpression') name = dotted(node);
        if (name && (DENY.test(name) || DENY_NAMESPACES.has(name.split('.')[0]) && name.includes('.'))) {
            const [line, column] = firstPos(node);
            const key = `${line}:${column}`;
            if (!reported.has(key)) {
                reported.add(key);
                errors.push(error('forbidden_call', `${name} is not available: scripts only see the chart bars passed in`, line, column));
            }
            return;
        }
        for (const [k, v] of Object.entries(node)) {
            if (k === 'parent') continue;
            if (Array.isArray(v)) v.forEach(visit);
            else if (v && typeof v === 'object') visit(v);
        }
    };
    visit(parsed.ast);
    return { version: parsed.version, errors };
}

/** Second layer on PineTS's generated JavaScript: no denied namespace may be bound from `$.pine`. */
export function deniedInGenerated(generated) {
    const ast = acorn.parse(`(${generated})`, { ecmaVersion: 'latest', sourceType: 'script' });
    const found = new Set();
    const seen = new WeakSet();
    const visit = (node) => {
        if (!node || typeof node !== 'object' || seen.has(node)) return;
        seen.add(node);
        if (node.type === 'Identifier' && DENY_NAMESPACES.has(node.name)) found.add(node.name);
        if ((node.type === 'Property' || node.type === 'MemberExpression') && !node.computed) {
            const key = node.type === 'Property' ? node.key : node.property;
            if (key?.type === 'Identifier' && DENY_NAMESPACES.has(key.name)) found.add(key.name);
        }
        for (const [k, v] of Object.entries(node)) {
            if (k === 'loc' || k === 'start' || k === 'end') continue;
            if (Array.isArray(v)) v.forEach(visit);
            else if (v && typeof v === 'object' && typeof v.type === 'string') visit(v);
        }
    };
    visit(ast);
    return [...found];
}

// PineTS runtime / closed-world errors name an identifier or method but carry no position: point at its
// first occurrence in code (comments and strings blanked). Parser errors carry "at L:C".
function codeOnly(source) {
    let out = '';
    let i = 0;
    while (i < source.length) {
        const c = source[i];
        if (c === '/' && source[i + 1] === '/') {
            while (i < source.length && source[i] !== '\n') { out += ' '; i++; }
        } else if (c === '"' || c === "'") {
            out += ' '; i++;
            while (i < source.length && source[i] !== c && source[i] !== '\n') {
                if (source[i] === '\\') { out += ' '; i++; }
                if (i < source.length) { out += source[i] === '\n' ? '\n' : ' '; i++; }
            }
            if (i < source.length && source[i] === c) { out += ' '; i++; }
        } else { out += c; i++; }
    }
    return out;
}

function position(source, index) {
    const before = source.slice(0, index);
    return [before.split('\n').length, index - before.lastIndexOf('\n')];
}

export function locate(source, message) {
    const at = /\bat (\d+):(\d+)\b/.exec(message);
    if (at) return [Number(at[1]), Number(at[2])];
    const code = codeOnly(source);
    const patterns = [];
    let m;
    if ((m = /identifier "([A-Za-z_]\w*)"/.exec(message))) patterns.push(new RegExp(`\\b${m[1]}\\b`));
    if ((m = /property "([A-Za-z_$][\w$]*)"/.exec(message))) patterns.push(new RegExp(`\\.\\s*${m[1].replace(/\$/g, '\\$')}\\b`));
    if ((m = /^\s*([a-z_]+)\.([a-z_]+)\b/.exec(message)) || (m = /\b(array|matrix|map|str|math|ta|label|line|box|table)\.([a-z_]+)\b/.exec(message))) {
        patterns.push(new RegExp(`\\b${m[1]}\\.${m[2]}\\b`), new RegExp(`\\.${m[2]}\\s*\\(`));
    }
    for (const re of patterns) {
        const hit = re.exec(code);
        if (hit) return position(source, hit.index);
    }
    return [undefined, undefined];
}
