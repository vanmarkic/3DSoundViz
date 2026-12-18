// Minimal DOM helpers for the control room: bound sliders, toggles, selects, refresh + MIDI learn hooks.
import { MOD_SOURCES, type Param } from '../types'

type Child = Node | string | null | undefined | false

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs: Record<string, any> = {}, ...children: Child[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') e.className = v
    else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v)
    else if (k.startsWith('on') && typeof v === 'function') (e as any)[k.toLowerCase()] = v
    else if (k === 'text') e.textContent = v
    else e.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) e.append(c)
  return e
}

const refreshers: { node: Element; fn: () => void }[] = []

export function onRefresh(node: Element, fn: () => void) {
  refreshers.push({ node, fn })
  fn()
}

export function refreshAll() {
  for (let i = refreshers.length - 1; i >= 0; i--) {
    const r = refreshers[i]
    if (!r.node.isConnected) { refreshers.splice(i, 1); continue }
    r.fn()
  }
}

/** Hook for MIDI learn: set by main. */
export const learnHook: { active: boolean; pick: (id: string, node: HTMLElement) => void } = { active: false, pick: () => {} }

function midiAttach(node: HTMLElement, id?: string) {
  if (!id) return
  node.dataset.midi = id
  node.addEventListener('pointerdown', (e) => {
    if (!learnHook.active) return
    e.preventDefault(); e.stopPropagation()
    learnHook.pick(id, node)
  }, true)
}

export interface SliderOpts {
  label: string
  get: () => number
  set: (v: number) => void
  id?: string
  def?: number
  fmt?: (v: number) => string
  vertical?: boolean
  cls?: string
  /** absolute: the value follows the pointer (crossfader) */
  abs?: boolean
}

/** A 0..1 fader. Drag = relative (no jump, Shift = fine), click = jump, double-click = reset,
 *  wheel and arrow keys nudge (Shift = bigger steps). */
export function slider(o: SliderOpts) {
  const fill = el('div', { class: 'fill' })
  const live = el('div', { class: 'live' })
  const val = el('span', { class: 'val' })
  const defMark = o.def !== undefined ? el('div', { class: 'def' }) : null
  const track = el('div', { class: 'track', tabindex: '0', role: 'slider', 'aria-label': o.label || 'amount',
    title: `${o.label ? o.label + ' — ' : ''}drag (Shift = fine) · click = jump · double-click = reset · ←/→ or wheel (once clicked) = nudge` }, fill, defMark, live)
  const root = el('div', { class: `slider ${o.vertical ? 'vertical' : ''} ${o.cls ?? ''}` },
    el('label', { title: o.label }, o.vertical ? '' : o.label, val), track)
  const fmt = o.fmt ?? ((v: number) => String(Math.round(v * 100)))
  const clamp = (v: number) => Math.max(0, Math.min(1, v))
  const pos = (v: number) => `${v * 100}%`
  if (defMark) { if (o.vertical) defMark.style.bottom = pos(o.def!); else defMark.style.left = pos(o.def!) }
  const show = () => {
    const v = o.get()
    if (o.vertical) fill.style.height = pos(v)
    else fill.style.width = pos(v)
    val.textContent = fmt(v)
    track.setAttribute('aria-valuenow', String(Math.round(v * 100)))
    root.classList.toggle('changed', o.def !== undefined && Math.abs(v - o.def) > 0.004)
  }
  const set = (v: number) => { o.set(clamp(v)); show(); uiHooks.changed() }
  let drag: { id: number; x: number; y: number; v: number; moved: boolean } | null = null
  const at = (e: PointerEvent) => {
    const r = track.getBoundingClientRect()
    return o.vertical ? 1 - (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width
  }
  track.addEventListener('pointerdown', (e) => {
    if (learnHook.active || e.button !== 0) return
    track.focus({ preventScroll: true })
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, v: o.get(), moved: false }
    track.setPointerCapture(e.pointerId)
    if (o.abs) { set(at(e)); drag.moved = true }
    track.focus({ preventScroll: true })
  })
  track.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return
    if (o.abs) { set(at(e)); return }
    const d = o.vertical ? drag.y - e.clientY : e.clientX - drag.x
    if (!drag.moved && Math.abs(d) < 3) return
    drag.moved = true
    const r = track.getBoundingClientRect()
    const size = o.vertical ? r.height : r.width
    // relative: the value follows the hand from where it was, never jumps
    set(drag.v + (d / size) * (e.shiftKey ? 0.1 : 1))
    if (e.shiftKey) { drag.x = e.clientX; drag.y = e.clientY; drag.v = o.get() }
  })
  const end = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return
    if (!drag.moved) set(at(e))
    drag = null
    uiHooks.commit()
  }
  track.addEventListener('pointerup', end)
  track.addEventListener('pointercancel', () => { drag = null })
  track.addEventListener('dblclick', () => { if (o.def !== undefined) { set(o.def); uiHooks.commit() } })
  let wheelT = 0
  // the wheel only changes a fader that has focus (clicked or tabbed to); otherwise the page scrolls
  track.addEventListener('wheel', (e) => {
    if (document.activeElement !== track) return
    e.preventDefault()
    set(o.get() - Math.sign(e.deltaY) * (e.shiftKey ? 0.05 : 0.01))
    clearTimeout(wheelT); wheelT = window.setTimeout(() => uiHooks.commit(), 400)
  }, { passive: false })
  track.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.1 : 0.01
    const k = e.key
    let v: number | null = null
    if (k === 'ArrowRight' || k === 'ArrowUp') v = o.get() + step
    else if (k === 'ArrowLeft' || k === 'ArrowDown') v = o.get() - step
    else if (k === 'Home') v = 0
    else if (k === 'End') v = 1
    else if ((k === 'Backspace' || k === 'Delete') && o.def !== undefined) v = o.def
    if (v === null) return
    e.preventDefault(); e.stopPropagation()
    set(v); uiHooks.commit()
  })
  dragNumber(val, o.get, set, o.def, o.vertical)
  midiAttach(track, o.id)
  onRefresh(root, show)
  return Object.assign(root, { setLive(v: number | null) {
    if (v === null) { live.style.display = 'none'; return }
    live.style.display = 'block'
    if (o.vertical) live.style.bottom = `${v * 100}%`
    else live.style.left = `${v * 100}%`
  } })
}

/** Modul8-style number field: drag the value left / right (or up / down) to change it, Shift = fine,
 *  double-click = reset. 200 px of travel = the whole range. */
function dragNumber(node: HTMLElement, get: () => number, set: (v: number) => void, def?: number, vertical = false) {
  node.classList.add('drag-num')
  node.title = 'Drag left / right to change (Shift = fine) · double-click = reset'
  let d: { id: number; x: number; y: number; v: number } | null = null
  node.addEventListener('pointerdown', (e) => {
    if (learnHook.active || e.button !== 0) return
    e.preventDefault(); e.stopPropagation()
    d = { id: e.pointerId, x: e.clientX, y: e.clientY, v: get() }
    node.setPointerCapture(e.pointerId)
    node.classList.add('dragging')
  })
  node.addEventListener('pointermove', (e) => {
    if (!d || e.pointerId !== d.id) return
    const px = (e.clientX - d.x) + (d.y - e.clientY) * (vertical ? 1 : 0.5)
    set(d.v + (px / 200) * (e.shiftKey ? 0.1 : 1))
    if (e.shiftKey) { d.x = e.clientX; d.y = e.clientY; d.v = get() }
  })
  const end = (e: PointerEvent) => { if (d && e.pointerId === d.id) { d = null; node.classList.remove('dragging'); uiHooks.commit() } }
  node.addEventListener('pointerup', end)
  node.addEventListener('pointercancel', end)
  node.addEventListener('click', (e) => e.preventDefault())
  node.addEventListener('dblclick', (e) => { e.preventDefault(); e.stopPropagation(); if (def !== undefined) { set(def); uiHooks.commit() } })
}

/** Hooks main sets: changed() on every value change, commit() when a gesture ends (undo point). */
export const uiHooks = { changed: () => {}, commit: () => {} }

export function toggle(label: string, get: () => boolean, set: (v: boolean) => void, id?: string, cls = '') {
  const b = el('button', { class: `tog ${cls}` }, label)
  b.addEventListener('click', () => { if (!learnHook.active) { set(!get()); refreshAll(); uiHooks.commit() } })
  midiAttach(b, id)
  onRefresh(b, () => b.classList.toggle('on', get()))
  return b
}

export function button(label: string, fn: () => void, id?: string, cls = '') {
  const b = el('button', { class: cls }, label)
  b.addEventListener('click', () => { if (!learnHook.active) fn() })
  midiAttach(b, id)
  return b
}

export function select<T extends string | number>(options: { v: T; l: string; t?: string }[], get: () => T, set: (v: T) => void, cls = '') {
  const s = el('select', { class: cls })
  for (const o of options) s.append(el('option', { value: String(o.v), title: o.t }, o.l))
  s.addEventListener('change', () => {
    const o = options.find((x) => String(x.v) === s.value)
    if (o) { set(o.v); refreshAll(); uiHooks.commit() }
  })
  onRefresh(s, () => { s.value = String(get()) })
  return s
}

/** Extra modulation sources (stems), provided by main: value + readable label. */
export const modExtras: { list: () => { v: string; l: string }[] } = { list: () => [] }
const modLabel = (v: string) => modExtras.list().find((o) => o.v === v)?.l ?? v

/** A modulatable parameter: fader + a small ∿ chip that opens the modulation (source + amount).
 *  The modulation row only shows when a source is set or the chip is opened, so rows stay one line high. */
export function paramRow(label: string, get: () => Param, id?: string, def?: number, fmt?: (v: number) => string) {
  const s = slider({ label, get: () => get().v, set: (v) => (get().v = v), id, def, fmt, cls: label === 'Hue' ? 'hue' : undefined })
  const extra = modExtras.list()
  const cur = get().mod.src
  if (/^[sl]\d\./.test(cur) && !extra.some((o) => o.v === cur)) extra.push({ v: cur, l: cur })
  const opts = [
    ...MOD_SOURCES.map((m) => ({ v: m as string, l: m === 'none' ? 'mod: off' : `mod: ${m}` })),
    ...extra.map((o) => ({ v: o.v, l: `mod: ${o.l}` }))
  ] as { v: Param['mod']['src']; l: string }[]
  const src = select(opts, () => get().mod.src, (v) => {
    const p = get()
    // picking a source with the amount at zero would do nothing: start at +50
    if (p.mod.src === 'none' && v !== 'none' && Math.abs(p.mod.amt) < 0.02) p.mod.amt = 0.5
    p.mod.src = v
  }, 'mod-src')
  src.title = 'Modulation: move this fader automatically with the audio (bass, mid, high, level), the beat or an LFO. The blue bar is the amount.'
  const amt = slider({
    label: 'amount', get: () => (get().mod.amt + 1) / 2, set: (v) => (get().mod.amt = v * 2 - 1), def: 0.5,
    fmt: (v) => `${v >= 0.5 ? '+' : ''}${Math.round((v * 2 - 1) * 100)}`, cls: 'amt', id: id ? `${id}.amt` : undefined
  })
  const chip = el('button', { class: 'mod-chip', type: 'button', title: 'Modulation: click to make this fader follow the audio, the beat or an LFO' }, '∿')
  const row = el('div', { class: 'param' }, s, el('div', { class: 'mod' }, src, amt))
  chip.addEventListener('click', (e) => { e.stopPropagation(); row.classList.toggle('mod-open') })
  const lab = s.querySelector('label')!
  lab.insertBefore(chip, lab.querySelector('.val'))
  onRefresh(row, () => {
    const m = get().mod.src
    row.classList.toggle('modded', m !== 'none')
    chip.textContent = m === 'none' ? '∿' : `∿ ${modLabel(m)}`
    chip.classList.toggle('on', m !== 'none')
  })
  return Object.assign(row, { setLive: s.setLive })
}

/** A rotary knob (Modul8-style, compact): drag up/down (Shift = fine), double-click = reset,
 *  arrow keys or the wheel (once focused) nudge. Same value model as slider(). */
export function knob(o: SliderOpts & { color?: string }) {
  const dial = el('div', { class: 'dial', tabindex: '0', role: 'slider', 'aria-label': o.label,
    title: `${o.label} — drag up/down (Shift = fine) · double-click = reset · ↑/↓` })
  const val = el('span', { class: 'kval' })
  const root = el('div', { class: `knob ${o.cls ?? ''}` }, dial, el('span', { class: 'klab' }, o.label), val)
  if (o.color) root.style.setProperty('--k', o.color)
  const fmt = o.fmt ?? ((v: number) => String(Math.round(v * 100)))
  const clamp = (v: number) => Math.max(0, Math.min(1, v))
  const show = () => {
    const v = o.get()
    dial.style.setProperty('--v', String(v))
    val.textContent = fmt(v)
    dial.setAttribute('aria-valuenow', String(Math.round(v * 100)))
    root.classList.toggle('changed', o.def !== undefined && Math.abs(v - o.def) > 0.004)
  }
  const set = (v: number) => { o.set(clamp(v)); show(); uiHooks.changed() }
  let drag: { id: number; y: number; v: number } | null = null
  dial.addEventListener('pointerdown', (e) => {
    if (learnHook.active || e.button !== 0) return
    dial.focus({ preventScroll: true })
    drag = { id: e.pointerId, y: e.clientY, v: o.get() }
    dial.setPointerCapture(e.pointerId)
    e.preventDefault()
  })
  dial.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return
    const d = (drag.y - e.clientY) / 160
    set(drag.v + d * (e.shiftKey ? 0.15 : 1))
    if (e.shiftKey) { drag.y = e.clientY; drag.v = o.get() }
  })
  const end = (e: PointerEvent) => { if (drag && e.pointerId === drag.id) { drag = null; uiHooks.commit() } }
  dial.addEventListener('pointerup', end)
  dial.addEventListener('pointercancel', () => { drag = null })
  dial.addEventListener('dblclick', () => { if (o.def !== undefined) { set(o.def); uiHooks.commit() } })
  let wheelT = 0
  dial.addEventListener('wheel', (e) => {
    if (document.activeElement !== dial) return
    e.preventDefault()
    set(o.get() - Math.sign(e.deltaY) * (e.shiftKey ? 0.05 : 0.01))
    clearTimeout(wheelT); wheelT = window.setTimeout(() => uiHooks.commit(), 400)
  }, { passive: false })
  dial.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.1 : 0.01
    let v: number | null = null
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') v = o.get() + step
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') v = o.get() - step
    else if ((e.key === 'Backspace' || e.key === 'Delete') && o.def !== undefined) v = o.def
    if (v === null) return
    e.preventDefault(); e.stopPropagation()
    set(v); uiHooks.commit()
  })
  dragNumber(val, o.get, set, o.def)
  midiAttach(dial, o.id)
  onRefresh(root, show)
  return root
}
