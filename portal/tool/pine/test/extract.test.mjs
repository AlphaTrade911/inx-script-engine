// BUILD/TEST HOST ONLY: imports third-party packages (pinets / zod) or runs PineTS in a
// browser; do not run on developer machines. `npm ci && node build.mjs && npm test` there.
// PineTS 0.13.1 output → pine.result mapping, checked against the contract mock built from the same
// fixture (pine-bridge § 2.4), plus the host helpers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PineTS, Indicator } from 'pinets'
import { PineResult } from '../protocol.js'
import { extract, declaredOverlay } from '../extract.js'
import { AppRun, markerOf, toProtocolBars, resolutionMs } from '../host.js'

const read = (name) => readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8')
const bars = JSON.parse(read('bars.json'))
const NONCE = '6c0e2f9a-1b2c-4d3e-8f4a-5b6c7d8e9f01'

async function run(code, inputs) {
  const ctx = await new PineTS(bars).run(new Indicator(code, inputs || {}))
  const out = extract(ctx, bars, code)
  return { type: 'pine.result', protocol: 1, nonce: NONCE, ok: true, ...out, errors: [], stats: { ms: 1, bars: bars.length } }
}

test('MA cross matches the contract mock', async () => {
  const result = await run(read('ma_cross.pine'))
  assert.ok(PineResult.safeParse(result).success)
  const mock = JSON.parse(read('pine.result.ok.json'))
  assert.deepEqual(result.plots.map((p) => p.id), mock.plots.map((p) => p.id))
  assert.equal(result.plots[0].pane, 'overlay')
  assert.deepEqual(result.plots[0].values.slice(0, 20), mock.plots[0].values.slice(0, 20))
  // The mock lists a sample of the shapes and signals: each of them must be in our output.
  const key = (s) => [s.time, s.shape, s.location, s.title, s.color].join('|')
  const ours = new Set(result.shapes.map(key))
  for (const s of mock.shapes) assert.ok(ours.has(key(s)), key(s))
  const signals = new Set(result.signals.map((s) => JSON.stringify(s)))
  for (const s of mock.signals) assert.ok(signals.has(JSON.stringify(s)), JSON.stringify(s))
})

test('strategy with exits, short side, hline, inputs', async () => {
  const result = await run(read('strat.pine'), { Fast: 5 })
  assert.ok(PineResult.safeParse(result).success)
  assert.ok(result.plots.some((p) => p.id === 'Level' && p.values.every((v) => v === 2650)))
  assert.ok(result.signals.some((s) => s.side === 'short'))
  assert.ok(result.signals.some((s) => s.exitTime === null), 'open signal kept with null exit')
  const buy = result.shapes.find((s) => s.title === 'Buy')
  assert.equal(buy.shape, 'triangleup')
  assert.equal(buy.location, 'belowbar')
  assert.equal(buy.text, 'B')
  assert.ok(!result.plots.some((p) => p.id.startsWith('bgcolor')), 'backgrounds are not lines')
})

test('separate pane when overlay is not declared', async () => {
  const result = await run('//@version=5\nindicator("RSI")\nplot(ta.rsi(close, 14), "RSI")\n')
  assert.equal(result.plots[0].pane, 'separate')
  assert.equal(declaredOverlay({}, '//@version=5\nstrategy("x", overlay = true)\n'), true)
})

test('host helpers: bars, markers, app run message', () => {
  const rows = [{ time: 7200000, open: 1, high: 2, low: 0.5, close: 1.5 }, { time: 3600000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 },
    { time: 3600000, open: 1, high: 2, low: 0.5, close: 1.4 }, { time: NaN, open: 1, high: 1, low: 1, close: 1 }]
  const out = toProtocolBars(rows, '60', 5000)
  assert.deepEqual(out.map((b) => [b.openTime, b.closeTime, b.volume, b.close]), [[3600000, 7199999, 0, 1.4], [7200000, 10799999, 0, 1.5]])
  assert.equal(toProtocolBars(rows, '60', 1).length, 1)
  assert.equal(resolutionMs('1D'), 86400000)
  const b = { low: 1, high: 3, close: 2 }
  assert.deepEqual(markerOf({ shape: 'triangleup', location: 'belowbar' }, b), { up: true, price: 1 })
  assert.deepEqual(markerOf({ shape: 'triangledown', location: 'abovebar' }, b), { up: false, price: 3 })
  assert.equal(AppRun.safeParse({ type: 'pine.run', runId: 'r1', code: 'x' }).data.maxBars, 5000)
  assert.equal(AppRun.safeParse({ type: 'pine.run', runId: 'r1', code: 'x', maxBars: 99999 }).success, false)
})
