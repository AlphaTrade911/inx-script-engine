// SB socket server: one newline-terminated JSON request per connection, one JSON reply.
// Requests: `pine.run` (contract PineRun), `pine.compile`, `pine.ping` (schema.mjs); replies are
// PineResult / PineReady from contracts/pine-bridge.md, so SB and the portal sandbox report alike.
// Each job runs in a fresh `node --permission` child with an empty environment, a heap cap, a
// wall-clock timeout and an output cap. One job at a time (0.5 CPU / 512 MB container).
//   PINE_SOCKET   listen path (default /run/pine/pine.sock; a \\.\pipe\ name works on Windows)
import { spawn } from 'node:child_process';
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { error, RUNNER } from './policy.mjs';
import { PineResult, SbRequest } from './schema.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOCKET = process.env.PINE_SOCKET || '/run/pine/pine.sock';
const CONCURRENCY = 1;
const QUEUE = 8;
const NO_NONCE = '00000000-0000-4000-8000-000000000000';
export const PINETS = JSON.parse(readFileSync(path.join(HERE, 'node_modules', 'pinets', 'package.json'), 'utf8')).version;

let running = 0;
const waiting = [];

export function failure(req, code, message, ms = 0) {
    return { type: 'pine.result', protocol: 1, nonce: req?.nonce ?? NO_NONCE, ok: false, plots: [], shapes: [], signals: [],
        errors: [error(code, message)], stats: { ms, bars: req?.bars?.length ?? 0 } };
}

async function slot(req, fn) {
    if (running >= CONCURRENCY) {
        if (waiting.length >= QUEUE) return failure(req, 'engine_unavailable', 'sandbox busy, retry later');
        await new Promise((resolve) => waiting.push(resolve));
    }
    running++;
    try { return await fn(); } finally { running--; waiting.shift()?.(); }
}

// Node permission model: read access to the runner directory only; no fs write, child process,
// worker, addon or WASI permission. `__proto__` access throws.
export const CHILD_FLAGS = Object.freeze([
    '--permission', `--allow-fs-read=${HERE}`,
    `--max-old-space-size=${RUNNER.heapMb}`, '--max-semi-space-size=8',
    '--disable-proto=throw', '--no-experimental-websocket',
]);

/** Run one validated request in a fresh child. Always resolves to a PineResult. */
export function runChild(req, { timeoutMs } = {}) {
    const limit = Math.min(timeoutMs ?? req.timeoutMs ?? RUNNER.timeoutMs, RUNNER.timeoutMs);
    const started = Date.now();
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [...CHILD_FLAGS, path.join(HERE, 'child.mjs')],
            { cwd: HERE, env: {}, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        let stdout = '';
        let stderr = '';
        let reason = null;
        const kill = (why) => { if (!reason) { reason = why; child.kill('SIGKILL'); } };
        const timer = setTimeout(() => kill('timeout'), limit);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d) => { stdout += d; if (stdout.length > RUNNER.outputBytes) kill('output'); });
        child.stderr.on('data', (d) => { if (stderr.length < 16384) stderr += d; });
        child.stdin.on('error', () => {});
        // A spawn failure (e.g. EAGAIN under pids_limit) must not become an uncaught 'error' that kills the server.
        child.on('error', () => { if (!reason) reason = 'spawn'; });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            const ms = Date.now() - started;
            if (reason === 'timeout') return resolve(failure(req, 'timeout', `script exceeded ${limit} ms`, ms));
            if (reason === 'output') return resolve(failure(req, 'too_large', 'script output exceeded the size limit', ms));
            // Memory overflow is code=runtime, message "memory limit exceeded". A SIGKILL we did not send
            // is the kernel / gVisor OOM killer acting on the job.
            if (/heap out of memory|Allocation failed|Array buffer allocation failed/i.test(stderr)
                || signal === 'SIGABRT' || signal === 'SIGKILL' || code === 134 || code === 137) {
                return resolve(failure(req, 'runtime', 'memory limit exceeded', ms));
            }
            const line = stdout.split('\n').find((l) => l.startsWith('{'));
            try {
                return resolve(PineResult.parse(JSON.parse(line)));
            } catch {
                // Whatever the script did to its runner is the script's failure, never "SB unavailable".
                return resolve(failure(req, 'runtime', `the sandbox ended the run without a result (${signal || code || reason})`, ms));
            }
        });
        child.stdin.end(JSON.stringify(req));
    });
}

function reply(socket, body) {
    socket.end(JSON.stringify(body) + '\n');
}

export function handle(socket) {
    let buf = '';
    let done = false;
    socket.setEncoding('utf8');
    socket.setTimeout(RUNNER.timeoutMs * (QUEUE + 2), () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', async (chunk) => {
        if (done) return;
        buf += chunk;
        if (buf.length > RUNNER.requestBytes) { done = true; return reply(socket, failure(null, 'invalid_input', 'request too large')); }
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        done = true;
        let req;
        try {
            req = SbRequest.parse(JSON.parse(buf.slice(0, nl)));
        } catch (err) {
            const issue = err?.issues?.[0];
            const where = issue ? `${issue.path.join('.')}: ${issue.message}` : 'malformed JSON';
            return reply(socket, failure(null, 'invalid_input', `invalid request (${where})`));
        }
        if (req.type === 'pine.ping') return reply(socket, { type: 'pine.ready', protocol: 1, engine: { name: 'pinets', version: PINETS } });
        let result;
        try {
            result = await slot(req, () => runChild(req));
        } catch {
            result = failure(req, 'runtime', 'the sandbox ended the run without a result');
        }
        if (!socket.destroyed) reply(socket, result);
    });
}

export function listen(target = SOCKET) {
    if (!target.startsWith('\\\\')) rmSync(target, { force: true });
    const server = net.createServer({ allowHalfOpen: false }, handle);
    server.maxConnections = CONCURRENCY + QUEUE + 4;
    return new Promise((resolve) => server.listen(target, () => {
        if (!target.startsWith('\\\\')) chmodSync(target, 0o660);
        resolve(server);
    }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    // One bad job or client must never take the socket server down (callers would get an empty reply).
    process.on('uncaughtException', (err) => process.stderr.write(`uncaught: ${err?.message ?? err}\n`));
    process.on('unhandledRejection', (err) => process.stderr.write(`unhandled: ${err?.message ?? err}\n`));
    const server = await listen();
    process.stdout.write(`pine sandbox listening on ${SOCKET} (pinets ${PINETS})\n`);
    const stop = () => server.close(() => process.exit(0));
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
}
