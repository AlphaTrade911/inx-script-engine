// INX script host (pine-bridge § 1, § 4 "tv_chart"): loaded by tv_chart.html before tv_chart.js
// as pine/pine_host.js. Owns the hidden sandbox iframe, validates everything it sends back with
// zod, and draws the result on the TradingView chart: script lines through a custom indicator,
// buy / sell markers as arrows, strategy signals as execution shapes, open-signal entry as a
// horizontal reference line. Analysis display only: nothing here places an order.
//
// Hooks tv_chart.js provides (window.InxPine is defined by this file):
//   widget option   custom_indicators_getter: PineJS => Promise.resolve(InxPine.indicators(PineJS))
//   onChartReady    InxPine.attach(api)   api = { widget(), post(message), readBars(to, countBack) }
//   symbol/interval InxPine.chartChanged()
//   destroy()       InxPine.detach()
//   receive()       messages whose type starts with "pine." → InxPine.receive(message)
//
// App ⇄ page messages (JSON over the existing KlinePost channel):
//   app → page  {type:'pine.run', runId, code, inputs?, maxBars?, timeoutMs?, labels?{long,short,exit}}
//               {type:'pine.clear'} {type:'pine.undo'}
//   page → app  {type:'pine.state', runId, state:'loading'|'running'}
//               {type:'pine.result', runId, ok, errors[], plots[{title,color,pane,shown}], shapes, signals[], stats}
//               {type:'pine.cleared', reason:'user'|'chart'} {type:'pine.undone', runId|null}
// The token never reaches the sandbox: pine.run carries only code, bars and inputs.
// SPDX-License-Identifier: AGPL-3.0-only
import * as z from 'zod'
import { LIMITS, PROTOCOL, PineReady, PineResult, failure } from './protocol.js'

const SLOTS = 8
const READY_MS = 5000
const PALETTE = ['#2962FF', '#FF9800', '#AB47BC', '#26A69A', '#EF5350', '#7E57C2', '#FFCA28', '#8D6E63']
// Shown in the chart legend: no words, so no language (the Chinese UI must not show English).
const STUDY = { overlay: 'INX', separate: 'INX · 2' }
const PLOT_TYPE = { line: 0, histogram: 1, cross: 3, area: 4, columns: 5, circles: 6, stepline: 9 }
const MAX_MARKERS = 500, MAX_EXECUTIONS = 200

const short = z.string().max(LIMITS.text)
export const AppRun = z.object({
  type: z.literal('pine.run'), runId: z.string().min(1).max(64),
  code: z.string().min(1).refine((s) => new TextEncoder().encode(s).length <= LIMITS.codeBytes, 'code too large'),
  inputs: z.record(short, z.union([z.number().finite(), z.boolean(), short])).optional(),
  maxBars: z.number().int().min(50).max(LIMITS.bars).default(LIMITS.bars),
  timeoutMs: z.number().int().min(1000).max(10000).default(10000),
  // Marker texts in the UI language (default L / S / X).
  labels: z.object({ long: z.string().max(8), short: z.string().max(8), exit: z.string().max(8) }).partial().optional(),
  k: z.string().optional(),
}).strip()

function uuid() {
  const cr = globalThis.crypto
  if (cr && typeof cr.randomUUID === 'function') return cr.randomUUID()
  const b = new Uint8Array(16); cr.getRandomValues(b)
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20)
}

export function resolutionMs(resolution) {
  const r = String(resolution || '')
  if (/^\d*D$/.test(r)) return 86400000 * (parseInt(r, 10) || 1)
  if (/^\d*W$/.test(r)) return 604800000 * (parseInt(r, 10) || 1)
  if (/^\d*M$/.test(r)) return 2592000000 * (parseInt(r, 10) || 1)
  if (/^\d+S$/.test(r)) return 1000 * parseInt(r, 10)
  return 60000 * (parseInt(r, 10) || 1)
}

/** Chart bars {time(ms), open, high, low, close, volume} → protocol bars, ascending, deduplicated. */
export function toProtocolBars(rows, resolution, maxBars) {
  const byTime = new Map()
  for (const r of rows || []) {
    if (!r) continue
    const t = Number(r.time), o = Number(r.open), h = Number(r.high), l = Number(r.low), c = Number(r.close)
    if (![t, o, h, l, c].every(Number.isFinite) || t < 0) continue
    const v = Number(r.volume)
    byTime.set(Math.trunc(t), { openTime: Math.trunc(t), open: o, high: h, low: l, close: c, volume: Number.isFinite(v) && v > 0 ? v : 0, closeTime: 0 })
  }
  const bars = [...byTime.values()].sort((a, b) => a.openTime - b.openTime).slice(-maxBars)
  const step = resolutionMs(resolution)
  bars.forEach((b, i) => {
    const next = bars[i + 1]
    b.closeTime = Math.max(b.openTime, (next ? Math.min(next.openTime, b.openTime + step) : b.openTime + step) - 1)
  })
  return bars
}

/** Which arrow a pine shape becomes and the price it sits at. */
export function markerOf(shape, bar) {
  const up = /up$/.test(shape.shape) || (!/down$/.test(shape.shape) && (shape.location === 'belowbar' || shape.location === 'bottom'))
  let price
  if (shape.location === 'belowbar' || shape.location === 'bottom') price = bar.low
  else if (shape.location === 'abovebar' || shape.location === 'top') price = bar.high
  else price = bar.close
  return { up, price }
}

const state = {
  api: null, frame: null, ready: false, readyTimer: null, rebuilt: false, queue: null,
  run: null, // {runId, nonce, bars, timer}
  values: { overlay: new Map(), separate: new Map() }, // time(ms) → number[SLOTS]
  entities: [], executions: [], generation: 0,
  shown: null, previous: null, // {runId, result, bars, chartKey, summary}
}

function post(message) { if (state.api) { try { state.api.post(message) } catch (e) { /* page gone */ } } }

function chart() {
  try { const w = state.api && state.api.widget(); return w ? w.activeChart() : null } catch (e) { return null }
}

function chartKey() {
  const c = chart()
  try { return c ? String(c.symbol()).toUpperCase() + '|' + String(c.resolution()) : '' } catch (e) { return '' }
}

// ───────────────────────── sandbox frame ─────────────────────────
function sandboxUrl() {
  const script = document.querySelector('script[src*="pine_host"]')
  const base = script ? script.src : location.href
  return new URL(script ? 'sandbox.html' : 'pine/sandbox.html', base).toString()
}

function destroyFrame() {
  clearTimeout(state.readyTimer)
  if (state.frame) { try { state.frame.remove() } catch (e) { /* detached */ } }
  state.frame = null
  state.ready = false
}

function buildFrame() {
  destroyFrame()
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-scripts') // never allow-same-origin: the page must stay opaque
  frame.setAttribute('aria-hidden', 'true')
  frame.setAttribute('tabindex', '-1')
  frame.setAttribute('referrerpolicy', 'no-referrer')
  frame.title = 'INX script sandbox'
  frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden'
  frame.src = sandboxUrl()
  state.frame = frame
  document.body.appendChild(frame)
  state.readyTimer = setTimeout(() => {
    if (state.ready) return
    if (!state.rebuilt) { state.rebuilt = true; buildFrame(); return }
    destroyFrame()
    const pending = state.queue
    state.queue = null
    if (pending) post(appFailure(pending.runId, 'engine_unavailable', 'script engine unavailable'))
  }, READY_MS)
}

function ensureFrame() { if (!state.frame) { state.rebuilt = false; buildFrame() } }

function onFrameMessage(event) {
  const frame = state.frame
  if (!frame || event.source !== frame.contentWindow || event.origin !== 'null') return
  const data = event.data
  if (!data || typeof data !== 'object') return
  if (data.type === 'pine.ready') {
    if (!PineReady.safeParse(data).success) { onEngineBroken(); return }
    clearTimeout(state.readyTimer)
    state.ready = true
    state.rebuilt = false
    const pending = state.queue
    state.queue = null
    if (pending) dispatch(pending)
    return
  }
  if (data.type !== 'pine.result') return
  const run = state.run
  if (!run || data.nonce !== run.nonce) return // stale or forged
  const parsed = PineResult.safeParse(data)
  if (!parsed.success) { onEngineBroken(); return }
  clearTimeout(run.timer)
  state.run = null
  onResult(run, parsed.data)
}
if (typeof window !== 'undefined') window.addEventListener('message', onFrameMessage)

function onEngineBroken() {
  const run = state.run
  state.run = null
  if (run) { clearTimeout(run.timer); post(appFailure(run.runId, 'engine_unavailable', 'script engine returned an invalid message')) }
  buildFrame()
}

function appFailure(runId, code, message) {
  const f = failure('00000000-0000-4000-8000-000000000000', code, message)
  return { type: 'pine.result', runId, ok: false, errors: f.errors, plots: [], shapes: 0, signals: [], stats: f.stats }
}

// ───────────────────────── running ─────────────────────────
async function readBars(maxBars) {
  const c = chart()
  if (!c || !state.api || typeof state.api.readBars !== 'function') throw new Error('chart not ready')
  const resolution = String(c.resolution())
  const rows = []
  let to = Math.floor(Date.now() / 1000) + Math.ceil(resolutionMs(resolution) / 1000)
  for (let page = 0; page < 12 && rows.length < maxBars; page++) {
    const r = await state.api.readBars(to, Math.min(LIMITS.bars, maxBars - rows.length))
    const batch = (r && Array.isArray(r.bars)) ? r.bars : []
    if (!batch.length) break
    rows.unshift(...batch)
    const first = Math.min(...batch.map((b) => Number(b.time)))
    const nextTo = Math.floor(first / 1000)
    if (!(nextTo < to) || (r && r.done)) break
    to = nextTo
  }
  return { bars: toProtocolBars(rows, resolution, maxBars), key: chartKey() }
}

async function start(message) {
  const parsed = AppRun.safeParse(message)
  if (!parsed.success) {
    post(appFailure(String((message && message.runId) || '').slice(0, 64), 'invalid_input', parsed.error.issues[0].message))
    return
  }
  const run = parsed.data
  cancelCurrent()
  post({ type: 'pine.state', runId: run.runId, state: 'loading' })
  let loaded
  try { loaded = await readBars(run.maxBars) } catch (e) { loaded = null }
  if (!loaded || !loaded.bars.length) { post(appFailure(run.runId, 'engine_unavailable', 'no chart bars')); return }
  const job = { runId: run.runId, code: run.code, inputs: run.inputs, timeoutMs: run.timeoutMs, bars: loaded.bars, key: loaded.key,
    labels: Object.assign({ long: 'L', short: 'S', exit: 'X' }, run.labels || {}) }
  ensureFrame()
  if (!state.ready) { state.queue = job; return }
  dispatch(job)
}

function dispatch(job) {
  const nonce = uuid()
  const message = { type: 'pine.run', protocol: PROTOCOL, nonce, code: job.code, bars: job.bars, timeoutMs: job.timeoutMs }
  if (job.inputs && Object.keys(job.inputs).length) message.inputs = job.inputs
  state.run = { runId: job.runId, nonce, bars: job.bars, key: job.key, labels: job.labels,
    timer: setTimeout(() => {
      // The sandbox missed its own timeout: drop the frame entirely.
      if (!state.run || state.run.nonce !== nonce) return
      state.run = null
      buildFrame()
      post(appFailure(job.runId, 'timeout', 'script ran longer than ' + job.timeoutMs + ' ms'))
    }, job.timeoutMs + 2000) }
  post({ type: 'pine.state', runId: job.runId, state: 'running' })
  state.frame.contentWindow.postMessage(message, '*')
}

function cancelCurrent() {
  state.queue = null
  const run = state.run
  if (!run) return
  clearTimeout(run.timer)
  state.run = null
  try { state.frame.contentWindow.postMessage({ type: 'pine.cancel', protocol: PROTOCOL, nonce: run.nonce }, '*') } catch (e) { /* frame gone */ }
}

function summarize(runId, result, shown) {
  return {
    type: 'pine.result', runId, ok: result.ok, errors: result.errors,
    plots: result.plots.map((p) => ({ title: p.title, color: p.color, pane: p.pane, shown: shown.has(p) })),
    shapes: result.shapes.length, signals: result.signals, stats: result.stats,
  }
}

function onResult(run, result) {
  if (!result.ok) { post(summarize(run.runId, result, new Set())); return }
  if (run.key && run.key !== chartKey()) return // chart moved on while running; chartChanged already told the app
  if (state.shown) state.previous = state.shown
  const shown = render(result, run.bars, run.labels)
  state.shown = { runId: run.runId, result, bars: run.bars, key: run.key, labels: run.labels, shown }
  post(summarize(run.runId, result, shown))
}

// ───────────────────────── drawing ─────────────────────────
function clearLayers() {
  state.generation++
  const c = chart()
  for (const id of state.entities) { try { c && c.removeEntity(id) } catch (e) { /* disposed */ } }
  for (const e of state.executions) { try { e.remove() } catch (err) { /* disposed */ } }
  state.entities = []
  state.executions = []
  state.values = { overlay: new Map(), separate: new Map() }
}

function keep(generation, id) {
  if (id == null) return
  if (generation !== state.generation) { try { const c = chart(); c && c.removeEntity(id) } catch (e) { /* disposed */ } return }
  state.entities.push(id)
}

function render(result, bars, labels) {
  labels = labels || { long: 'L', short: 'S', exit: 'X' }
  clearLayers()
  const c = chart()
  const shown = new Set()
  if (!c) return shown
  const generation = state.generation
  const byTime = new Map(bars.map((b, i) => [b.openTime, i]))
  // Lines: up to SLOTS per pane through the custom indicators.
  for (const pane of ['overlay', 'separate']) {
    const plots = result.plots.filter((p) => p.pane === pane).slice(0, SLOTS)
    if (!plots.length) continue
    plots.forEach((p) => shown.add(p))
    const table = state.values[pane]
    bars.forEach((b, i) => table.set(b.openTime, plots.map((p) => (p.values[i] == null ? NaN : p.values[i]))))
    const overrides = {}
    plots.forEach((p, i) => {
      overrides['plot_' + i + '.color'] = (p.color || PALETTE[i]).slice(0, 7)
      overrides['plot_' + i + '.plottype'] = PLOT_TYPE[p.kind] == null ? 0 : PLOT_TYPE[p.kind]
    })
    for (let i = plots.length; i < SLOTS; i++) overrides['plot_' + i + '.visible'] = false
    Promise.resolve(c.createStudy(STUDY[pane], pane === 'overlay', true, {}, overrides, { disableUndo: true }))
      .then((id) => keep(generation, id), () => { /* custom indicators unavailable: markers still show */ })
  }
  // Markers: the newest MAX_MARKERS script shapes as arrows, text drawn as plain text.
  for (const s of result.shapes.slice(-MAX_MARKERS)) {
    const i = byTime.get(s.time)
    if (i === undefined) continue
    const { up, price } = markerOf(s, bars[i])
    Promise.resolve(c.createShape({ time: Math.floor(s.time / 1000), price }, {
      shape: up ? 'arrow_up' : 'arrow_down', lock: true, disableSelection: true, disableSave: true, disableUndo: true,
      showInObjectsTree: false, text: s.text || '',
      overrides: { color: (s.color || (up ? '#26A69A' : '#EF5350')).slice(0, 7), fontsize: 11 },
    })).then((id) => keep(generation, id), () => { /* drawing API unavailable */ })
  }
  // Strategy signals: entry / exit execution arrows; an open signal also gets a reference line.
  for (const s of result.signals.slice(-MAX_EXECUTIONS)) {
    execution(c, generation, s.entryTime, s.entryPrice, s.side === 'long' ? 'buy' : 'sell', s.side === 'long' ? labels.long : labels.short)
    if (s.exitTime != null && s.exitPrice != null) execution(c, generation, s.exitTime, s.exitPrice, s.side === 'long' ? 'sell' : 'buy', labels.exit)
    else {
      Promise.resolve(c.createShape({ time: Math.floor(s.entryTime / 1000), price: s.entryPrice }, {
        shape: 'horizontal_line', lock: true, disableSelection: true, disableSave: true, disableUndo: true, showInObjectsTree: false,
        text: s.side === 'long' ? labels.long : labels.short,
        overrides: { linecolor: '#D99114', linestyle: 2, linewidth: 1, showLabel: true, textcolor: '#D99114', horzLabelsAlign: 'left', fontsize: 11 },
      })).then((id) => keep(generation, id), () => { /* drawing API unavailable */ })
    }
  }
  return shown
}

function execution(c, generation, timeMs, price, direction, text) {
  try {
    Promise.resolve(c.createExecutionShape({ disableUndo: true })).then((shape) => {
      if (!shape) return
      if (generation !== state.generation) { try { shape.remove() } catch (e) { /* disposed */ } return }
      shape.setTime(Math.floor(timeMs / 1000)).setPrice(price).setDirection(direction).setText(text)
        .setArrowColor(direction === 'buy' ? '#26A69A' : '#EF5350').setTextColor(direction === 'buy' ? '#26A69A' : '#EF5350')
      state.executions.push(shape)
    }, () => { /* unavailable */ })
  } catch (e) { /* unavailable */ }
}

// ───────────────────────── custom indicators ─────────────────────────
function indicator(PineJS, name, pane) {
  const plots = [], styles = {}, defaults = {}
  for (let i = 0; i < SLOTS; i++) {
    plots.push({ id: 'plot_' + i, type: 'line' })
    styles['plot_' + i] = { title: '#' + (i + 1), histogramBase: 0 }
    defaults['plot_' + i] = { linestyle: 0, linewidth: 1, plottype: 0, trackPrice: false, transparency: 0, visible: true, color: PALETTE[i] }
  }
  return {
    name,
    metainfo: {
      _metainfoVersion: 53, id: name.replace(/\s/g, '') + '@tv-basicstudies-1', name, description: name, shortDescription: 'INX',
      is_hidden_study: false, is_price_study: pane === 'overlay', isCustomIndicator: true, format: { type: 'inherit' },
      plots, defaults: { styles: defaults, precision: 4, inputs: {} }, styles, inputs: [],
    },
    constructor: function () {
      this.main = function (context) {
        const t = PineJS.Std.time(context)
        const row = state.values[pane].get(t)
        const out = new Array(SLOTS)
        for (let i = 0; i < SLOTS; i++) out[i] = row && row[i] != null ? row[i] : NaN
        return out
      }
    },
  }
}

// ───────────────────────── public API ─────────────────────────
const InxPine = {
  indicators(PineJS) { return [indicator(PineJS, STUDY.overlay, 'overlay'), indicator(PineJS, STUDY.separate, 'separate')] },
  attach(api) {
    state.api = api
    state.entities = []
    state.executions = []
    state.shown = null
    state.previous = null
  },
  detach() {
    cancelCurrent()
    state.api = null
    state.entities = []
    state.executions = []
    state.shown = null
    state.previous = null
  },
  chartChanged() {
    cancelCurrent()
    if (!state.shown && !state.entities.length) return
    clearLayers()
    state.shown = null
    state.previous = null
    post({ type: 'pine.cleared', reason: 'chart' })
  },
  receive(message) {
    if (!message || typeof message.type !== 'string') return
    switch (message.type) {
      case 'pine.run': start(message); break
      case 'pine.clear':
        cancelCurrent()
        clearLayers()
        if (state.shown) state.previous = state.shown
        state.shown = null
        post({ type: 'pine.cleared', reason: 'user' })
        break
      case 'pine.undo': {
        cancelCurrent()
        const back = state.previous
        state.previous = null
        if (back && back.key === chartKey()) {
          const shown = render(back.result, back.bars, back.labels)
          state.shown = Object.assign({}, back, { shown })
          post({ type: 'pine.undone', runId: back.runId })
        } else {
          clearLayers()
          state.shown = null
          post({ type: 'pine.undone', runId: null })
        }
        break
      }
    }
  },
}

if (typeof window !== 'undefined') window.InxPine = InxPine
export default InxPine
