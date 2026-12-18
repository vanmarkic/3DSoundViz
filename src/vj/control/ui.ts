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
}

/** A 0..1 fader. Drag horizontally (or vertically), double-click to reset. */
export function slider(o: SliderOpts) {
  const fill = el('div', { class: 'fill' })
  const live = el('div', { class: 'live' })
  const val = el('span', { class: 'val' })
  const track = el('div', { class: 'track' }, fill, live)
  const root = el('div', { class: `slider ${o.vertical ? 'vertical' : ''} ${o.cls ?? ''}` },
    el('label', { title: o.label }, o.vertical ? '' : o.label, val), track)
  const fmt = o.fmt ?? ((v: number) => String(Math.round(v * 100)))
  const show = () => {
    const v = o.get()
    if (o.vertical) fill.style.height = `${v * 100}%`
    else fill.style.width = `${v * 100}%`
    val.textContent = fmt(v)
  }
  let dragging = false
  const setFrom = (e: PointerEvent) => {
    const r = track.getBoundingClientRect()
    const v = o.vertical ? 1 - (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width
    o.set(Math.max(0, Math.min(1, v)))
    show()
  }
  track.addEventListener('pointerdown', (e) => {
    if (learnHook.active) return
    dragging = true
    track.setPointerCapture(e.pointerId)
    setFrom(e)
  })
  track.addEventListener('pointermove', (e) => { if (dragging) setFrom(e) })
  track.addEventListener('pointerup', () => { dragging = false })
  track.addEventListener('dblclick', () => { if (o.def !== undefined) { o.set(o.def); show() } })
  track.addEventListener('wheel', (e) => {
    e.preventDefault()
    o.set(Math.max(0, Math.min(1, o.get() - Math.sign(e.deltaY) * 0.02)))
    show()
  }, { passive: false })
  midiAttach(track, o.id)
  onRefresh(root, show)
  return Object.assign(root, { setLive(v: number | null) {
    if (v === null) { live.style.display = 'none'; return }
    live.style.display = 'block'
    if (o.vertical) live.style.bottom = `${v * 100}%`
    else live.style.left = `${v * 100}%`
  } })
}

export function toggle(label: string, get: () => boolean, set: (v: boolean) => void, id?: string, cls = '') {
  const b = el('button', { class: `tog ${cls}` }, label)
  b.addEventListener('click', () => { if (!learnHook.active) { set(!get()); refreshAll() } })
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

export function select<T extends string | number>(options: { v: T; l: string }[], get: () => T, set: (v: T) => void, cls = '') {
  const s = el('select', { class: cls })
  for (const o of options) s.append(el('option', { value: String(o.v) }, o.l))
  s.addEventListener('change', () => {
    const o = options.find((x) => String(x.v) === s.value)
    if (o) { set(o.v); refreshAll() }
  })
  onRefresh(s, () => { s.value = String(get()) })
  return s
}

/** A modulatable parameter: fader + modulation source + amount. */
export function paramRow(label: string, get: () => Param, id?: string, def?: number, fmt?: (v: number) => string) {
  const s = slider({ label, get: () => get().v, set: (v) => (get().v = v), id, def, fmt })
  const src = select(MOD_SOURCES.map((m) => ({ v: m, l: m === 'none' ? 'mod: off' : `mod: ${m}` })), () => get().mod.src, (v) => (get().mod.src = v), 'mod-src')
  const amt = slider({
    label: '', get: () => (get().mod.amt + 1) / 2, set: (v) => (get().mod.amt = v * 2 - 1), def: 0.5,
    fmt: (v) => `${v >= 0.5 ? '+' : ''}${Math.round((v * 2 - 1) * 100)}`, cls: 'amt', id: id ? `${id}.amt` : undefined
  })
  const row = el('div', { class: 'param' }, s, el('div', { class: 'mod' }, src, amt))
  onRefresh(row, () => row.classList.toggle('modded', get().mod.src !== 'none'))
  return Object.assign(row, { setLive: s.setLive })
}
