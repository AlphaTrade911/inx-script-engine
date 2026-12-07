// PineTS 0.13.1 Context → pine.result fields (pine-bridge § 2.4). Pure functions, tested in Node.
// SPDX-License-Identifier: AGPL-3.0-only
import { LIMITS, LOCATIONS, SHAPES } from './protocol.js'

function hexColor(value) {
  if (typeof value !== 'string') return null
  let v = value.trim()
  const short = /^#([0-9A-Fa-f])([0-9A-Fa-f])([0-9A-Fa-f])$/.exec(v)
  if (short) v = '#' + short[1] + short[1] + short[2] + short[2] + short[3] + short[3]
  if (/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/.test(v)) return v.toUpperCase()
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v)
  if (!rgb) return null
  const hex = (n) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0')
  const alpha = rgb[4] == null ? '' : hex(Math.round(Math.max(0, Math.min(1, Number(rgb[4]))) * 255))
  return ('#' + hex(rgb[1]) + hex(rgb[2]) + hex(rgb[3]) + alpha).toUpperCase()
}

function clip(text) {
  if (text == null) return null
  const s = String(text)
  return s.length > LIMITS.text ? s.slice(0, LIMITS.text) : s
}

function kindOf(style) {
  const s = String(style || '').toLowerCase()
  if (s.includes('histogram')) return 'histogram'
  if (s.includes('columns')) return 'columns'
  if (s.includes('area')) return 'area'
  if (s.includes('circles')) return 'circles'
  if (s.includes('cross')) return 'cross'
  if (s.includes('step')) return 'stepline'
  return 'line'
}

function shapeOf(options, style) {
  if (String(style) === 'char') return 'char'
  const raw = String((options && options.shape) || '').toLowerCase().replace(/^shape_/, '').replace(/_/g, '')
  if (SHAPES.includes(raw)) return raw
  if (String(style).includes('arrow')) return 'arrowup'
  return 'circle'
}

function locationOf(options) {
  const raw = String((options && options.location) || '').toLowerCase()
  return LOCATIONS.includes(raw) ? raw : 'abovebar'
}

/**
 * True when the declaration says overlay=true. Same order as the server sandbox (SB):
 * ctx.indicator.overlay, then ctx.strategy.config.overlay (PineTS leaves ctx.indicator unset for
 * strategy()), then the declaration text as a last resort.
 */
export function declaredOverlay(ctx, code) {
  if (ctx && ctx.indicator && typeof ctx.indicator.overlay === 'boolean') return ctx.indicator.overlay
  const config = ctx && ctx.strategy && ctx.strategy.config
  if (config && typeof config.overlay === 'boolean') return config.overlay
  const decl = /\b(?:indicator|strategy|study)\s*\(([\s\S]*?)\)\s*(?:\n|$)/.exec(String(code || ''))
  if (decl && /\boverlay\s*=\s*true\b/.test(decl[1])) return true
  return false
}

export class TooLarge extends Error {}

/**
 * @param ctx  PineTS Context after run()
 * @param bars the bars passed in (openTime ascending)
 * @param code Pine source (only read for the overlay flag)
 */
export function extract(ctx, bars, code) {
  const overlay = declaredOverlay(ctx, code)
  const index = new Map()
  bars.forEach((b, i) => index.set(b.openTime, i))
  const plots = [], shapes = []
  for (const [id, plot] of Object.entries((ctx && ctx.plots) || {})) {
    if (id.startsWith('__') || !plot || !Array.isArray(plot.data)) continue
    const options = plot.options || {}, style = String(options.style || '')
    if (style === 'background' || style === 'fill' || style === 'label' || style.startsWith('drawing')) continue
    if (style === 'shape' || style === 'char' || style.includes('arrow')) {
      for (const point of plot.data) {
        if (!point || point.value !== true) continue
        const o = point.options || {}
        if (!Number.isInteger(point.time) || point.time < 0) continue
        shapes.push({
          time: point.time, title: clip(point.title || id), shape: shapeOf({ shape: o.shape || options.shape }, style),
          location: locationOf({ location: o.location || options.location }),
          color: hexColor(o.color || options.color), text: clip(o.text != null ? o.text : (options.text != null ? options.text : null)),
        })
        if (shapes.length > LIMITS.shapes) throw new TooLarge('too many shapes')
      }
      continue
    }
    // Numeric series aligned to bars; booleans and strings are not drawable lines.
    const values = new Array(bars.length).fill(null)
    let numeric = false
    for (const point of plot.data) {
      if (!point) continue
      const i = index.get(point.time)
      if (i === undefined) continue
      const v = point.value
      if (typeof v === 'number') { numeric = true; values[i] = Number.isFinite(v) ? v : null }
    }
    if (!numeric) continue
    plots.push({ id: clip(id), title: clip(options.title || id), kind: style === 'hline' ? 'line' : kindOf(style),
      color: hexColor(options.color), pane: overlay ? 'overlay' : 'separate', values })
    if (plots.length > LIMITS.plots) throw new TooLarge('too many plots')
  }
  const signals = []
  const strategy = ctx && ctx.strategy
  const trades = strategy ? [].concat(strategy.closedtrades || [], strategy.opentrades || []) : []
  for (const t of trades) {
    if (!t || !(Number(t.entry_price) > 0) || !Number.isFinite(Number(t.entry_time))) continue
    const closed = t.exit_price != null && Number(t.exit_price) > 0 && Number.isFinite(Number(t.exit_time))
    signals.push({
      side: Number(t.size) < 0 ? 'short' : 'long',
      entryTime: Math.max(0, Math.trunc(Number(t.entry_time))), entryPrice: Number(t.entry_price),
      exitTime: closed ? Math.max(0, Math.trunc(Number(t.exit_time))) : null, exitPrice: closed ? Number(t.exit_price) : null,
    })
    if (signals.length > LIMITS.signals) throw new TooLarge('too many signals')
  }
  signals.sort((a, b) => a.entryTime - b.entryTime)
  return { plots, shapes, signals }
}
