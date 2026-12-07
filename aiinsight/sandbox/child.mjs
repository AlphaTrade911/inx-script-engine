// One SB job, spawned per request by server.mjs as
//   node --permission --allow-fs-read=<runner dir> --max-old-space-size=256 ... child.mjs
// with an empty environment. Reads one validated request (pine.run / pine.compile) on stdin and writes
// one PineResult (contracts/pine-bridge.md §2.4) on stdout. No write, child-process, worker or addon
// permission; the container has no network.
import { readFileSync } from 'node:fs';
import { checkPine, deniedInGenerated, error, locate, RUNNER } from './policy.mjs';
import { LIMITS, PineResult, SbRequest } from './schema.mjs';

const out = process.stdout.write.bind(process.stdout);
const exit = process.exit.bind(process);
const started = performance.now();

// PineTS writes log.* and warnings to console; keep that off the result channel.
let logText = '';
for (const name of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table']) {
    console[name] = (...args) => {
        if (logText.length < RUNNER.logBytes) logText += args.map(String).join(' ').slice(0, 500) + '\n';
    };
}
// Belt and braces: no network in the container; also drop the web APIs from this realm.
for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'Request', 'Response', 'Headers']) {
    try { delete globalThis[name]; } catch { /* non-configurable */ }
}

const { PineTS, Indicator } = await import('pinets');
export const VERSION = JSON.parse(readFileSync(new URL('./node_modules/pinets/package.json', import.meta.url), 'utf8')).version;

let req = null;
function finish(ok, errors, extra = {}) {
    const result = { type: 'pine.result', protocol: 1, nonce: req?.nonce ?? '00000000-0000-4000-8000-000000000000', ok,
        plots: [], shapes: [], signals: [], errors: errors.slice(0, LIMITS.errors), ...extra,
        stats: { ms: Math.round(performance.now() - started), bars: req?.bars?.length ?? 0 } };
    const checked = PineResult.safeParse(result);
    const body = checked.success ? checked.data : {
        ...result, ok: false, plots: [], shapes: [], signals: [],
        errors: [error('too_large', 'result exceeds the pine-bridge limits')],
    };
    out(JSON.stringify(body) + '\n', () => exit(0));
}

const KINDS = ['histogram', 'area', 'columns', 'circles', 'cross', 'stepline'];
const SHAPES = new Set(['triangleup', 'triangledown', 'arrowup', 'arrowdown', 'circle', 'cross', 'xcross', 'diamond', 'square', 'flag', 'labelup', 'labeldown', 'char']);
const LOCATIONS = new Set(['abovebar', 'belowbar', 'top', 'bottom', 'absolute']);
const hex = (c) => (typeof c === 'string' && /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/.test(c) ? c : null);
const text = (s) => String(s).slice(0, LIMITS.text);

// Mapping rules of pine-bridge §2.4 (same as the portal sandbox glue).
function mapResult(ctx, bars) {
    const plots = [];
    const shapes = [];
    const overlay = (ctx.indicator?.overlay ?? ctx.strategy?.config?.overlay) === true;
    for (const [id, plot] of Object.entries(ctx.plots ?? {})) {
        if (id.startsWith('__')) continue;
        const o = plot?.options ?? {};
        const data = Array.isArray(plot?.data) ? plot.data : [];
        if (data.some((d) => typeof d?.value === 'boolean')) {
            const isChar = /char/i.test(String(o.style ?? '')) || o.char !== undefined;
            let shape = isChar ? 'char' : String(o.shape ?? 'shape_circle').replace(/^shape_/, '').replace(/_/g, '').toLowerCase();
            if (!SHAPES.has(shape)) shape = 'circle';
            let location = String(o.location ?? 'AboveBar').toLowerCase();
            if (!LOCATIONS.has(location)) location = 'abovebar';
            for (const d of data) {
                if (d?.value === true) shapes.push({ time: d.time, title: text(id), shape, location, color: hex(o.color), text: o.text == null ? null : text(o.text) });
            }
        } else {
            const style = String(o.style ?? '');
            const kind = KINDS.find((k) => style.includes(k)) ?? 'line';
            plots.push({ id: text(id), title: text(plot?.title ?? id), kind, color: hex(o.color), pane: overlay ? 'overlay' : 'separate',
                values: bars.map((_, i) => { const v = data[i]?.value; return typeof v === 'number' && Number.isFinite(v) ? v : null; }) });
        }
    }
    const s = ctx.strategy;
    const trades = [...(Array.isArray(s?.closedtrades) ? s.closedtrades : []), ...(Array.isArray(s?.opentrades) ? s.opentrades : [])];
    const signals = trades.filter((t) => t.entry_price > 0).map((t) => ({
        side: t.size < 0 ? 'short' : 'long', entryTime: t.entry_time, entryPrice: t.entry_price,
        exitTime: t.exit_time ?? null, exitPrice: t.exit_price > 0 ? t.exit_price : null,
    }));
    return { plots, shapes, signals };
}

function runtimeError(source, err) {
    const message = String(err?.message ?? err).replace(/^Failed to transpile Pine Script version \d+: /, '');
    const [line, column] = locate(source, err?.method ? `${err.method}: ${message}` : message);
    const closed = err?.name === 'ClosedWorldViolation' || /reserved property|Undeclared identifier|Unresolved Pine Script import/.test(message);
    return error(closed ? (/Undeclared identifier/.test(message) ? 'syntax' : 'forbidden_call') : 'runtime', message, line, column);
}

let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
try {
    req = SbRequest.parse(JSON.parse(raw));
} catch {
    finish(false, [error('invalid_input', 'invalid request')]);
}

if (req) {
    const source = req.code;
    const { errors: blocked } = checkPine(source);
    if (blocked.length) {
        finish(false, blocked);
    } else {
        const ind = new Indicator(source, req.inputs ?? {});
        let prepared = null;
        try {
            // Transpile only (pineToJS -> transformers -> ClosedWorldVerifier -> new Function wrapper);
            // nothing in the script body runs here.
            prepared = ind.prepare();
        } catch (err) {
            finish(false, [runtimeError(source, err)]);
        }
        if (prepared) {
            const again = prepared.fn._pineVersion == null ? ['javascript'] : deniedInGenerated(String(prepared.fn));
            if (again.length) {
                finish(false, [error('forbidden_call', `not available: ${again.join(', ')}`)]);
            } else if (req.type === 'pine.compile') {
                finish(true, []);
            } else {
                try {
                    const pine = new PineTS(req.bars);
                    pine.setImportResolver(null);
                    const ctx = await pine.run(ind);
                    finish(true, [], mapResult(ctx, req.bars));
                } catch (err) {
                    finish(false, [runtimeError(source, err)]);
                }
            }
        }
    }
}
