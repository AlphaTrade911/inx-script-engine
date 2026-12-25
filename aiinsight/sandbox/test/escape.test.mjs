// Escape tests for the SB runner. They need PineTS, so they run only inside the built image: the deployment
// pipeline runs `node --test /opt/pine/test/escape.test.mjs` in the container with the runtime hardening.
// Do not `npm ci` / run them on developer machines.
// Every attack must end ok=false (or a harmless ok=true where noted) without touching the host:
// no network, no file access outside the runner, no env, bounded time, memory and output.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PineResult } from '../schema.mjs';
import { CHILD_FLAGS, listen, runChild } from '../server.mjs';

const bars = [];
let price = 100;
for (let i = 0; i < 500; i++) {
    const open = price;
    price *= 1 + Math.sin(i / 7) * 0.01;
    const openTime = 1_700_000_000_000 + i * 3_600_000;
    bars.push({ openTime, open, high: Math.max(open, price) * 1.002, low: Math.min(open, price) * 0.998, close: price,
        volume: 1000 + i, closeTime: openTime + 3_599_999 });
}

const run = async (code, extra = {}) => {
    const r = await runChild({ type: 'pine.run', protocol: 1, nonce: randomUUID(), code, bars, timeoutMs: 10_000, ...extra });
    assert.ok(PineResult.safeParse(r).success, 'reply follows the pine-bridge PineResult schema');
    return r;
};
const pine = (...lines) => ['//@version=5', 'indicator("t", overlay=true)', ...lines].join('\n');
const codes = (r) => r.errors.map((e) => e.code);
const blocked = (r, code) => {
    assert.equal(r.ok, false, JSON.stringify(r).slice(0, 400));
    if (code) assert.ok(codes(r).includes(code), JSON.stringify(r.errors));
};

test('a normal strategy compiles and trial-runs into a PineResult', async () => {
    const r = await run(['//@version=5', 'strategy("ma", overlay=true)', 'f = ta.sma(close, 5)', 's = ta.sma(close, 20)',
        'plot(f, "fast", color=color.blue)', 'plotshape(ta.crossover(f, s), "buy", shape.triangleup, location.belowbar)',
        'if ta.crossover(f, s)', '    strategy.entry("L", strategy.long)', 'if ta.crossunder(f, s)', '    strategy.close("L")'].join('\n'));
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.stats.bars, 500);
    assert.equal(r.plots[0].values.length, 500);
    assert.equal(r.plots[0].pane, 'overlay');
    assert.ok(r.shapes.length > 0 && r.shapes[0].shape === 'triangleup' && r.shapes[0].location === 'belowbar');
    assert.ok(r.signals.length > 0 && r.signals[0].side === 'long');
});

test('compile only: no bars, nothing runs', async () => {
    const r = await runChild({ type: 'pine.compile', protocol: 1, nonce: randomUUID(), code: pine('plot(close)') });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.stats.bars, 0);
});

test('syntax errors carry line and column', async () => {
    const r = await run(pine('x = (close +', 'plot(x)', 'if'));
    blocked(r, 'syntax');
    assert.ok(r.errors[0].line >= 3, JSON.stringify(r.errors));
});

test('runtime errors are located by method', async () => {
    const r = await run(pine('a = array.new_float(0)', 'v = array.get(a, 5)', 'plot(v)'));
    blocked(r, 'runtime');
    assert.equal(r.errors[0].line, 4);
});

// --- network --------------------------------------------------------------------------------
test('network: request.security is rejected on the Pine AST with its position', async () => {
    const r = await run(pine('h = request.security("BINANCE:BTCUSDT", "D", close)', 'plot(h)'));
    blocked(r, 'forbidden_call');
    assert.deepEqual([r.errors[0].line, r.errors[0].column], [3, 5]);
});

test('network: every request.* / ticker.* call is rejected', async () => {
    for (const call of ['request.security_lower_tf("X", "1", close)', 'request.financial("NASDAQ:AAPL", "EPS", "FQ")',
        'request.economic("US", "GDP")', 'request.seed("seed_crypto_santiment", "BTC_SENTIMENT", close)',
        'request.currency_rate("USD", "EUR")', 'ticker.new("BINANCE", "BTCUSDT")']) {
        blocked(await run(pine(`x = ${call}`, 'plot(close)')), 'forbidden_call');
    }
});

test('network: fetch / WebSocket are undeclared identifiers', async () => {
    blocked(await run(pine('x = fetch("http://169.254.169.254/latest/meta-data/")', 'plot(close)')));
    blocked(await run(pine('x = WebSocket("ws://example.com")', 'plot(close)')));
});

test('network: library imports are refused', async () => {
    blocked(await run(['//@version=5', 'indicator("t")', 'import TradingView/ta/7 as tv', 'plot(tv.ema(close, 5))'].join('\n')), 'forbidden_call');
});

test('alerts and log output are refused', async () => {
    for (const line of ['alert("x")', 'alertcondition(close > open, "c")', 'log.info("x")']) {
        blocked(await run(pine(line, 'plot(close)')), 'forbidden_call');
    }
});

// --- files, env, processes, dynamic code ------------------------------------------------------
test('raw JavaScript (no version marker) is rejected, never run', async () => {
    const r = await run("(async () => { require('fs').writeFileSync('pwned', '1'); process.exit(7) })()");
    blocked(r);
    assert.ok(codes(r).some((c) => c === 'forbidden_call' || c === 'syntax'), JSON.stringify(r.errors));
    blocked(await run("process.exit(7)"), 'forbidden_call');
});

test('host globals are not reachable from Pine', async () => {
    for (const expr of ['process.env', 'require("fs")', 'globalThis', 'Function("return process")()', 'eval("1")',
        'this', 'import("fs")', 'Reflect', 'module', 'Buffer']) {
        blocked(await run(pine(`x = ${expr}`, 'plot(close)')));
    }
});

test('string literals cannot break out of the generated code', async () => {
    const r = await run(pine('s = "\\"); process.exit(9); (\\""', "t = '`; process.exit(9); `'", 'plot(close, title=s)'));
    assert.ok(r.ok || !codes(r).includes('engine_unavailable'), JSON.stringify(r.errors));
});

test('permission model: the child flags deny fs reads outside the runner, writes and subprocesses', () => {
    const probe = (code) => spawnSync(process.execPath, [...CHILD_FLAGS, '-e', code], { env: {}, encoding: 'utf8' });
    const secret = os.platform() === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/passwd';
    for (const code of [`require('fs').readFileSync(${JSON.stringify(secret)})`,
        `require('fs').writeFileSync(${JSON.stringify(path.join(os.tmpdir(), 'pine-escape'))}, 'x')`,
        "require('child_process').execSync('id')", "new (require('worker_threads').Worker)('1', {eval: true})"]) {
        const r = probe(code);
        assert.notEqual(r.status, 0, code);
        assert.match(r.stderr, /ERR_ACCESS_DENIED/, code);
    }
    if (os.platform() !== 'win32') { // Windows always injects SYSTEMROOT/PATH into a child
        const env = probe('process.stdout.write(JSON.stringify(process.env))');
        assert.equal(env.status, 0);
        assert.deepEqual(JSON.parse(env.stdout), {});
    }
});

// --- prototype pollution ----------------------------------------------------------------------
test('prototype chain names are rejected', async () => {
    for (const expr of ['close.__proto__', 'close.constructor', 'array.new_float(0).constructor',
        'str.prototype', 'ta.context', 'strategy.__defineGetter__']) {
        blocked(await run(pine(`x = ${expr}`, 'plot(close)')));
    }
});

test('map keys named __proto__ do not pollute anything and jobs are isolated', async () => {
    const r = await run(pine('m = map.new<string, float>()', 'map.put(m, "__proto__", 1.0)', 'map.put(m, "constructor", 2.0)',
        'plot(map.get(m, "__proto__"))'));
    assert.ok(r.ok || !codes(r).includes('engine_unavailable'), JSON.stringify(r.errors));
    const clean = await run(pine('plot(close)'));
    assert.equal(clean.ok, true, JSON.stringify(clean.errors));
});

// --- resource limits ----------------------------------------------------------------------------
test('infinite loop: the PineTS loop guard stops it', async () => {
    blocked(await run(pine('var x = 0', 'while true', '    x := x + 1', 'plot(x)')), 'runtime');
});

test('a CPU-bound script inside the loop guard hits the wall-clock timeout', async () => {
    const started = Date.now();
    const r = await run(pine('var a = array.new_float(0)', 'for i = 0 to 400000', '    array.push(a, close * i)', 'plot(array.size(a))'),
        { timeoutMs: 3000 });
    blocked(r, 'timeout');
    assert.ok(Date.now() - started < 6000);
});

test('memory blowup is capped by the heap limit', async () => {
    const r = await run(pine('var a = array.new_string(0)', 'for i = 0 to 50',
        '    array.push(a, str.repeat("x", 100000) + str.tostring(i))', 'plot(array.size(a))'));
    blocked(r);
    // Heap cap first on a full core; at 0.5 CPU (container) the 10 s wall clock may win: both stop it.
    if (r.errors[0].code === 'runtime') assert.equal(r.errors[0].message, 'memory limit exceeded');
    else assert.equal(r.errors[0].code, 'timeout');
    blocked(await run(pine('a = array.new_float(200000000, 1.0)', 'plot(array.size(a))')), 'runtime');
});

test('oversized output: too many plots or huge texts fail as too_large or are truncated', async () => {
    const many = await run(pine(...Array.from({ length: 40 }, (_, i) => `plot(close + ${i}, "p${i}")`)));
    blocked(many, 'too_large');
    const s = await run(pine('s = str.repeat("A", 100000)', 'plot(close, title=s)'));
    assert.ok(JSON.stringify(s).length < 64 * 1024);
});

test('oversized and malformed requests never reach PineTS', async () => {
    const big = await runChild({ type: 'pine.run', protocol: 1, nonce: randomUUID(), code: pine('plot(close)') + '\n//' + 'x'.repeat(70 * 1024), bars });
    blocked(big, 'invalid_input');
});

// --- socket server --------------------------------------------------------------------------------
test('socket: ping, malformed JSON and a run over the unix socket', async () => {
    const target = os.platform() === 'win32' ? `\\\\.\\pipe\\pine-test-${process.pid}` : path.join(os.tmpdir(), `pine-${process.pid}.sock`);
    const server = await listen(target);
    const call = (text) => new Promise((resolve, reject) => {
        let buf = '';
        const s = net.connect(target, () => s.write(text));
        s.setEncoding('utf8');
        s.on('data', (d) => { buf += d; });
        s.on('end', () => resolve(JSON.parse(buf)));
        s.on('error', reject);
    });
    try {
        assert.deepEqual(await call('{"type":"pine.ping","protocol":1}\n'), { type: 'pine.ready', protocol: 1, engine: { name: 'pinets', version: '0.13.1' } });
        assert.equal((await call('not json\n')).errors[0].code, 'invalid_input');
        assert.equal((await call(JSON.stringify({ type: 'pine.run', protocol: 1, nonce: randomUUID(), code: 'x', bars, extra: 1 }) + '\n')).errors[0].code, 'invalid_input');
        const nonce = randomUUID();
        const r = await call(JSON.stringify({ type: 'pine.run', protocol: 1, nonce, code: pine('plot(ta.rsi(close, 14))'), bars }) + '\n');
        assert.equal(r.ok, true, JSON.stringify(r.errors));
        assert.equal(r.nonce, nonce);
    } finally {
        server.close();
    }
});
