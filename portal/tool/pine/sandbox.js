// INX script sandbox page glue (pine-bridge § 1, § 4 "sandbox.js"). Runs in
// <iframe sandbox="allow-scripts" src="pine/sandbox.html">: opaque origin "null", no cookies,
// no storage, CSP connect-src 'none'. Starts the PineTS Worker from the string that
// worker-src.js put in self.__PINE_WORKER__, relays validated messages, enforces the timeout.
// SPDX-License-Identifier: AGPL-3.0-only
import { ENGINE, PROTOCOL, PineCancel, PineResult, PineRun, failure } from './protocol.js'

const ZERO_NONCE = '00000000-0000-4000-8000-000000000000'
let worker = null, workerUrl = null
let current = null // { nonce, timer, bars, started }

function reply(message) { parent.postMessage(message, '*') }

function isolated() {
  // Refuse to run when the page is not sandboxed: the origin must be opaque.
  try { return String(self.origin) === 'null' } catch (e) { return false }
}

function startWorker() {
  stopWorker()
  const source = self.__PINE_WORKER__
  if (typeof source !== 'string' || !source) throw new Error('worker source missing')
  workerUrl = workerUrl || URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
  worker = new Worker(workerUrl)
  worker.onmessage = (event) => {
    const run = current
    if (!run) return
    const parsed = PineResult.safeParse(event.data)
    finish(parsed.success && parsed.data.nonce === run.nonce
      ? parsed.data
      : failure(run.nonce, 'too_large', 'result does not fit the protocol limits', run.bars, performance.now() - run.started))
  }
  worker.onerror = (event) => {
    if (event && event.preventDefault) event.preventDefault()
    const run = current
    if (run) finish(failure(run.nonce, 'engine_unavailable', 'engine error: ' + ((event && event.message) || ''), run.bars, performance.now() - run.started))
    restart()
  }
}

function stopWorker() {
  if (worker) { try { worker.terminate() } catch (e) { /* gone */ } }
  worker = null
}

function restart() {
  try { startWorker() } catch (e) { worker = null }
}

function finish(message) {
  if (current) clearTimeout(current.timer)
  current = null
  reply(message)
}

function abort(code, text) {
  const run = current
  if (!run) return
  stopWorker()
  finish(failure(run.nonce, code, text, run.bars, performance.now() - run.started))
  restart()
}

window.addEventListener('message', (event) => {
  if (event.source !== parent) return
  const data = event.data
  if (!data || typeof data !== 'object') return
  if (data.type === 'pine.cancel') {
    const parsed = PineCancel.safeParse(data)
    if (parsed.success && current && current.nonce === parsed.data.nonce) abort('cancelled', 'cancelled')
    return
  }
  if (data.type !== 'pine.run') return
  const parsed = PineRun.safeParse(data)
  if (!parsed.success) {
    reply(failure(typeof data.nonce === 'string' && /^[0-9a-f-]{36}$/i.test(data.nonce) ? data.nonce : ZERO_NONCE,
      'invalid_input', parsed.error.issues.slice(0, 3).map((i) => i.path.join('.') + ': ' + i.message).join('; ')))
    return
  }
  const run = parsed.data
  if (current) abort('cancelled', 'superseded by a newer run')
  if (!worker) {
    restart()
    if (!worker) { reply(failure(run.nonce, 'engine_unavailable', 'engine could not start', run.bars.length)); return }
  }
  current = { nonce: run.nonce, bars: run.bars.length, started: performance.now(),
    timer: setTimeout(() => abort('timeout', 'script ran longer than ' + run.timeoutMs + ' ms'), run.timeoutMs) }
  worker.postMessage(run)
})

if (!isolated()) {
  // Loaded without the sandbox attribute (or with allow-same-origin): stay inert.
  console.error('[pine] sandbox.html must be framed with sandbox="allow-scripts" only')
} else {
  try {
    startWorker()
    reply({ type: 'pine.ready', protocol: PROTOCOL, engine: { name: ENGINE.name, version: ENGINE.version } })
  } catch (e) {
    reply(failure(ZERO_NONCE, 'engine_unavailable', 'engine could not start: ' + ((e && e.message) || e)))
  }
}
