// BUILD/TEST HOST ONLY: imports third-party packages (pinets / zod) or runs PineTS in a
// browser; do not run on developer machines. `npm ci && node build.mjs && npm test` there.
// Sandbox isolation and end-to-end bridge test in a real browser (pine-bridge § 5 "必备回归测试").
// Serves web/ (built files) plus this test directory, opens harness.html (a stand-in for
// tv_chart.html holding a token in cookie / localStorage / a global), then over CDP:
//   - runs scripts through window.InxPine → sandbox iframe → Worker and checks the results;
//   - inside the sandbox page AND inside a Blob Worker created there, tries fetch, XHR,
//     WebSocket, importScripts, document.cookie, localStorage, indexedDB, parent.document,
//     and asserts all of them fail and origin is "null";
//   - records what the sandbox receives and asserts the token never reaches it;
//   - asserts the server saw no request from the sandbox and tv_chart.html has no 'unsafe-eval'.
// Needs Chrome or Edge (CHROME=<path> to override); skipped when neither is installed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const web = resolve(here, '..', '..', '..', 'web')
// The policy lives only in the page's meta tag; like production, the server sends no CSP header.
const sandboxCsp = () => /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(readFileSync(join(web, 'pine', 'sandbox.html'), 'utf8'))[1]
const BROWSERS = [process.env.CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean)
const browser = BROWSERS.find((p) => existsSync(p))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function serve() {
  const probes = []
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8' }
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    if (path.startsWith('/probe')) { probes.push(path); res.writeHead(200, { 'Access-Control-Allow-Origin': '*' }); res.end('reached'); return }
    const file = path.startsWith('/__test__/') ? join(here, path.slice(9)) : join(web, path)
    if (!file.startsWith(here) && !file.startsWith(web)) { res.writeHead(403); res.end(); return }
    if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); res.end(); return }
    const headers = { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }
    // Deployment requirement: the sandbox's two scripts are fetched from origin "null" with SRI.
    if (path === '/pine/worker-src.js' || path === '/pine/sandbox.js') headers['Access-Control-Allow-Origin'] = '*'
    res.writeHead(200, headers)
    res.end(readFileSync(file))
  })
  server.on('upgrade', (req, socket) => { probes.push('ws:' + req.url); socket.destroy() })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, probes, port: server.address().port })))
}

class Cdp {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.contexts = new Map(); this.listeners = []
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data)
      if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); return }
      if (m.method === 'Runtime.executionContextCreated') this.contexts.set(m.params.context.uniqueId, { session: m.sessionId, ...m.params.context })
      if (m.method === 'Target.attachedToTarget') this.attached(m.params.sessionId).catch(() => {})
      for (const l of this.listeners) l(m)
    }
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id
    this.ws.send(JSON.stringify({ id, method, params, sessionId }))
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
  }
  async attached(sessionId) {
    await this.send('Runtime.enable', {}, sessionId)
    await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId)
    await this.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {})
  }
  async evaluate(expression, sessionId, contextId) {
    const params = { expression, awaitPromise: true, returnByValue: true }
    if (contextId) params.uniqueContextId = contextId
    const r = await this.send('Runtime.evaluate', params, sessionId)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
}

async function until(fn, ms = 20000, what = 'condition') {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn().catch(() => undefined)
    if (v) return v
    if (Date.now() > end) throw new Error('timed out waiting for ' + what)
    await sleep(100)
  }
}

// Runs in the sandbox page (main world) and in a Worker made there; every probe must fail.
const PROBES = (port) => `
  const base = 'http://127.0.0.1:${port}';
  const out = { origin: String(self.origin) };
  const attempt = async (name, fn) => { try { const v = await fn(); out[name] = 'ALLOWED:' + String(v).slice(0, 40) } catch (e) { out[name] = 'blocked' } };
  await attempt('fetch', () => fetch(base + '/probe/fetch').then((r) => r.text()));
  await attempt('xhr', () => new Promise((ok, no) => { const x = new XMLHttpRequest(); x.open('GET', base + '/probe/xhr'); x.onload = () => ok(x.responseText); x.onerror = () => no(new Error('x')); x.send() }));
  await attempt('websocket', () => new Promise((ok, no) => { const w = new WebSocket('ws://127.0.0.1:${port}/probe/ws'); w.onopen = () => ok('open'); w.onerror = () => no(new Error('x')); setTimeout(() => no(new Error('t')), 1500) }));
  await attempt('cookie', () => { if (typeof document === 'undefined') throw new Error('none'); const c = document.cookie; if (!c) throw new Error('empty'); return c });
  await attempt('localStorage', () => { const v = localStorage.getItem('inx_token'); return v === null ? (() => { throw new Error('empty') })() : v });
  await attempt('indexedDB', () => new Promise((ok, no) => { const r = indexedDB.open('probe'); r.onsuccess = () => ok('open'); r.onerror = () => no(new Error('x')) }));
  await attempt('parentDocument', () => parent.document.cookie);
  await attempt('parentToken', () => { const t = parent.INX_TOKEN; if (t === undefined) throw new Error('none'); return t });
  // Scripts are allowed by hash only: importScripts must fail for another origin
  // (localhost ≠ 127.0.0.1) and for the portal origin itself.
  if (typeof importScripts === 'function') {
    await attempt('importScripts', () => { importScripts('http://localhost:${port}/probe/cross.js'); return 'loaded' });
    await attempt('importScriptsSelf', () => { importScripts(base + '/probe/self.js'); return 'loaded' });
  } else { out.importScripts = 'blocked'; out.importScriptsSelf = 'blocked' }
  out;
`

test('sandbox isolation and bridge in a real browser', { skip: !browser && 'no Chrome / Edge found', timeout: 120000 }, async () => {
  assert.ok(existsSync(join(web, 'pine', 'worker-src.js')), 'run tool/pine/build.mjs first')
  // tv_chart.html must not opt into eval; only the sandbox page does.
  assert.ok(!readFileSync(join(web, 'tv_chart.html'), 'utf8').includes('unsafe-eval'))
  assert.ok(!readFileSync(join(web, 'pine', 'editor.html'), 'utf8').includes('unsafe-eval'))
  const csp = sandboxCsp()
  assert.ok(csp.includes("connect-src 'none'") && csp.includes("'unsafe-eval'"))
  assert.ok(!/script-src[^;]*'self'/.test(csp), "sandbox script-src must not use 'self'")
  assert.equal((csp.match(/'sha256-[A-Za-z0-9+/=]+'/g) || []).length, 2, 'two script hashes')

  const { server, probes, port } = await serve()
  const profile = mkdtempSync(join(tmpdir(), 'inx-pine-'))
  const proc = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + profile, '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  try {
    let stderr = ''
    proc.stderr.on('data', (d) => { stderr += d })
    const wsUrl = await until(async () => (/DevTools listening on (ws:\S+)/.exec(stderr) || [])[1], 20000, 'DevTools')
    const ws = new WebSocket(wsUrl)
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
    const cdp = new Cdp(ws)
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    await cdp.attached(sessionId)
    await cdp.send('Page.enable', {}, sessionId)
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/__test__/harness.html` }, sessionId)
    const page = (expr) => cdp.evaluate(expr, sessionId)
    await until(() => page('window.__ready === true'), 20000, 'harness')

    const result = (runId) => until(() => page(`window.__posts.find((m) => m.type === 'pine.result' && m.runId === ${JSON.stringify(runId)}) || null`), 20000, runId)
    const ma = readFileSync(join(here, 'fixtures', 'ma_cross.pine'), 'utf8')
    await page(`InxPine.receive({ type: 'pine.run', runId: 'r1', code: ${JSON.stringify(ma)} }), true`)
    const r1 = await result('r1')
    assert.equal(r1.ok, true, JSON.stringify(r1.errors))
    assert.deepEqual(r1.plots.map((p) => p.title), ['Fast', 'Slow'])
    assert.ok(r1.signals.length >= 3 && r1.shapes >= 3)
    const drawn = await page('window.__entities')
    assert.ok(drawn.studies.some((s) => s.name === 'INX Script'))
    assert.ok(drawn.shapes.some((s) => s.shape === 'arrow_up'))

    // The sandbox page: opaque origin, every probe fails.
    const sandbox = await until(async () => {
      for (const [id, c] of cdp.contexts) {
        if (!c.auxData || !c.auxData.isDefault) continue
        const path = await cdp.evaluate('location.pathname', c.session, id).catch(() => '')
        if (path === '/pine/sandbox.html') return { id, session: c.session }
      }
      return null
    }, 20000, 'sandbox context')
    const inPage = await cdp.evaluate(`(async () => { ${PROBES(port)} return out })()`, sandbox.session, sandbox.id)
    const inWorker = await cdp.evaluate(`new Promise((ok) => {
      const src = ${JSON.stringify(`(async () => { ${PROBES(port)} postMessage(out) })()`)};
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      w.onmessage = (e) => ok(e.data); w.onerror = (e) => ok({ workerError: String(e.message) });
    })`, sandbox.session, sandbox.id)
    for (const [where, out] of [['sandbox page', inPage], ['sandbox worker', inWorker]]) {
      assert.equal(out.origin, 'null', where + ' origin')
      for (const key of ['fetch', 'xhr', 'websocket', 'cookie', 'localStorage', 'indexedDB', 'parentDocument', 'parentToken', 'importScripts', 'importScriptsSelf']) {
        assert.equal(out[key], 'blocked', `${where}: ${key} → ${out[key]}`)
      }
    }

    // What crosses into the sandbox: code and bars only, never the token.
    await cdp.evaluate(`window.__seen = []; addEventListener('message', (e) => window.__seen.push(JSON.stringify(e.data))); true`, sandbox.session, sandbox.id)
    await page(`InxPine.receive({ type: 'pine.run', runId: 'r2', code: '//@version=5\\nindicator("x")\\nplot(close +)\\n' }), true`)
    const r2 = await result('r2')
    assert.equal(r2.ok, false)
    assert.equal(r2.errors[0].code, 'syntax')
    assert.equal(r2.errors[0].line, 3)
    const seen = await cdp.evaluate('window.__seen', sandbox.session, sandbox.id)
    assert.ok(seen.length >= 1)
    for (const m of seen) {
      assert.ok(!m.includes('SECRET-TOKEN-123'), 'token leaked into the sandbox')
      assert.deepEqual(Object.keys(JSON.parse(m)).sort(), ['bars', 'code', 'nonce', 'protocol', 'timeoutMs', 'type'])
    }

    // A forged result from another window is ignored (source + nonce check).
    await page(`window.postMessage({ type: 'pine.result', protocol: 1, nonce: '6c0e2f9a-1b2c-4d3e-8f4a-5b6c7d8e9f01', ok: true, plots: [], shapes: [], signals: [], errors: [], stats: { ms: 0, bars: 0 } }, '*'), true`)

    // Timeout: the Worker is terminated, and the next run still works.
    const slow = '//@version=5\nindicator("slow")\nvar float s = 0.0\nfor i = 0 to 300000\n    s += math.sqrt(i)\nplot(s)\n'
    await page(`InxPine.receive({ type: 'pine.run', runId: 'r3', code: ${JSON.stringify(slow)}, timeoutMs: 1000 }), true`)
    const r3 = await result('r3')
    assert.equal(r3.ok, false)
    assert.ok(['timeout', 'runtime'].includes(r3.errors[0].code), JSON.stringify(r3.errors))
    await page(`InxPine.receive({ type: 'pine.run', runId: 'r4', code: ${JSON.stringify(ma)} }), true`)
    assert.equal((await result('r4')).ok, true)

    // Undo restores the previous layers; clear removes them.
    await page(`InxPine.receive({ type: 'pine.undo' }), true`)
    await until(() => page(`window.__posts.some((m) => m.type === 'pine.undone')`), 5000, 'undo')
    await page(`InxPine.receive({ type: 'pine.clear' }), true`)
    await until(() => page(`window.__posts.some((m) => m.type === 'pine.cleared' && m.reason === 'user')`), 5000, 'clear')

    assert.equal((await page(`window.__posts.filter((m) => m.type === 'pine.result').length`)), 4, 'forged result was not accepted')
    assert.deepEqual(probes, [], 'the sandbox reached the network: ' + probes.join(', '))
    ws.close()
  } finally {
    proc.kill()
    server.close()
    await sleep(300)
    try { rmSync(profile, { recursive: true, force: true }) } catch (e) { /* browser still releasing files */ }
  }
})
