// INX script Worker (pine-bridge § 1): runs PineTS 0.13.1 on the bars it is given and nothing else.
// Lives in a Blob Worker of the opaque-origin sandbox page; no provider, no import resolver,
// no network (CSP connect-src 'none' + lockdown.js). Bundled by build.mjs into worker-src.js.
// SPDX-License-Identifier: AGPL-3.0-only
import './lockdown.js'
import { PineTS, Indicator } from 'pinets'
import { PineRun, PineResult, failure, position, PROTOCOL } from './protocol.js'
import { extract, TooLarge } from './extract.js'

function errorCode(err) {
  const name = String((err && err.name) || ''), message = String((err && err.message) || err || '')
  if (/^Failed to transpile/.test(message) || /\bat \d+:\d+\b/.test(message) || name === 'SyntaxError') return 'syntax'
  return 'runtime'
}

function cleanMessage(err) {
  return String((err && err.message) || err || 'error').replace(/^Failed to transpile Pine Script version \d+: /, '')
}

self.onmessage = async (event) => {
  const started = performance.now()
  const parsed = PineRun.safeParse(event.data)
  if (!parsed.success) {
    const nonce = event.data && typeof event.data.nonce === 'string' ? event.data.nonce : '00000000-0000-4000-8000-000000000000'
    self.postMessage(failure(nonce, 'invalid_input', parsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ')))
    return
  }
  const run = parsed.data, bars = run.bars
  let result
  try {
    const pine = new PineTS(bars)
    if (typeof pine.setImportResolver === 'function') pine.setImportResolver(null)
    const ctx = await pine.run(new Indicator(run.code, run.inputs || {}))
    const { plots, shapes, signals } = extract(ctx, bars, run.code)
    result = { type: 'pine.result', protocol: PROTOCOL, nonce: run.nonce, ok: true, plots, shapes, signals, errors: [],
      stats: { ms: Math.round(performance.now() - started), bars: bars.length } }
  } catch (err) {
    if (err instanceof TooLarge) {
      result = failure(run.nonce, 'too_large', err.message, bars.length, performance.now() - started)
    } else {
      const message = cleanMessage(err), at = position(message)
      result = failure(run.nonce, errorCode(err), message, bars.length, performance.now() - started, at.line, at.column)
    }
  }
  // Self-check against the shared schema: over-limit output is a failure, never truncated.
  if (!PineResult.safeParse(result).success) {
    result = failure(run.nonce, 'too_large', 'result does not fit the protocol limits', bars.length, performance.now() - started)
  }
  self.postMessage(result)
}
