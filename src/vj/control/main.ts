// Control room: preview monitors, 6-layer mixer, inspector, FX, clip bank, audio/BPM, MIDI, output routing.
import { Engine } from '../engine'
import { AudioEngine, type AudioSource } from '../audio'
import { Clock } from '../clock'
import { Link, type Msg } from '../sync'
import { Midi } from '../midi'
import { Stem, STEM_FEATS, loadStemConfs, saveStemConfs } from '../stems'
import { LiveLink } from '../live'
import { putMedia, deleteMedia, allMedia } from '../store'
import { asMedia, needsConversion, convert } from '../convert'
import { DEFAULT_CODE, GENERATORS, genById } from '../gen'
import { parseIsf, isfNorm, isfValue, ISF_EXAMPLE } from '../isf'
import {
  buildFrame, clone, defaultShow, lerpInto, randomizeLayer, randomizeScene, loadShow, makeLayer, normalizeShow, normalizeScene, saveShow, setGenerator, speedRate,
  type ModInputs
} from '../state'
import { BLEND_MODES, CLIP_COUNT, LAYER_COUNT, type Frame, type LayerState, type Scene, type ShowState, type AutoAnim } from '../types'
import { el, slider, knob, toggle, button, select, paramRow, refreshAll, onRefresh, learnHook, uiHooks, modExtras } from './ui'

// ---------------------------------------------------------------- state
let show: ShowState = loadShow() ?? defaultShow()
const clock = new Clock()
clock.bpm = show.bpm
clock.autoBpm = show.autoBpm
const audio = new AudioEngine()
const midi = new Midi()
const layerTimes = new Array(LAYER_COUNT).fill(0).map(() => Math.random() * 100)
// ---- video playheads (one per layer), Modul8-style: speed, reverse, loop / ping-pong / once, in/out, bar sync
const vpos = new Array(LAYER_COUNT).fill(0) // seconds
const vdir = new Array(LAYER_COUNT).fill(1) // ping-pong direction
const AUTO_PRESET = { move: 0.5, scale: 0.3, spin: 0.35, color: 0.15 }
const autoAmt = (a: AutoAnim) => a.move + a.scale + a.rot + a.spin + a.color
const vmid: string[] = new Array(LAYER_COUNT).fill('')
const vhold = new Array(LAYER_COUNT).fill(false) // scratching: the hand holds the playhead
function vspan(l: LayerState, dur: number) {
  let a = Math.min(l.vid.a, l.vid.b) * dur, b = Math.max(l.vid.a, l.vid.b) * dur
  if (b - a < 0.05) b = Math.min(dur, a + 0.05)
  return [a, b]
}
function vrate(l: LayerState, span: number) {
  if (l.vid.bars > 0) return span / ((l.vid.bars * 240) / clock.bpm)
  return speedRate(l.vid.rate) * speedRate(show.masterSpeed ?? 0.5)
}
// ---- per-layer change transition: fade through black, the content swaps at the darkest point
const dips: ({ t: number; dur: number; apply: (() => void) | null } | null)[] = new Array(LAYER_COUNT).fill(null)
function swapLayer(i: number, apply: () => void) {
  const l = show.scene.layers[i]
  const visible = (lastFrame?.layers[i]?.opacity ?? 0) > 0.01 && !show.blackout
  if (!l.swap || !visible) { apply(); return }
  if (dips[i]?.apply) dips[i]!.apply!()
  dips[i] = { t: 0, dur: (l.swap * 60) / clock.bpm, apply }
}
function stepDips(dt: number, frames: Frame[]) {
  dips.forEach((d, i) => {
    if (!d) return
    d.t += dt / d.dur
    if (d.t >= 0.5 && d.apply) { d.apply(); d.apply = null; refreshAll() }
    if (d.t >= 1) { dips[i] = null; return }
    const k = Math.abs(1 - 2 * d.t)
    for (const f of frames) f.layers[i].opacity *= k
  })
}

function restartVideo(i: number) {
  vmid[i] = ''
  if (scrub?.i === i) { scrub.bar.classList.remove('flash'); void scrub.bar.offsetWidth; scrub.bar.classList.add('flash') }
}
function stepVideos(dt: number) {
  return show.scene.layers.map((l, i) => {
    if (l.gen !== 'media' || !l.mediaId) return { t: -1, r: 1 }
    const dur = engine.videoDuration(l.mediaId)
    if (!dur) return { t: -1, r: 1 }
    const [a, b] = vspan(l, dur), len = b - a
    if (vmid[i] !== l.mediaId) { vmid[i] = l.mediaId; vpos[i] = l.vid.rev ? b : a; vdir[i] = 1 }
    if (vhold[i] || l.vid.pause) return { t: vpos[i], r: 0 }
    const rate = vrate(l, len)
    const d = (l.vid.rev ? -1 : 1) * (l.vid.mode === 'ping' ? vdir[i] : 1)
    let p = vpos[i] + dt * rate * d
    let r = rate * d
    if (l.vid.mode === 'loop') {
      if (p > b) p = a + ((p - b) % len)
      else if (p < a) p = b - ((a - p) % len)
    } else if (l.vid.mode === 'ping') {
      if (p > b) { p = Math.max(a, b - (p - b)); vdir[i] *= -1 }
      else if (p < a) { p = Math.min(b, a + (a - p)); vdir[i] *= -1 }
    } else if (p >= b || p <= a) { p = Math.max(a, Math.min(b, p)); r = 0 }
    vpos[i] = p
    return { t: p, r }
  })
}

const mediaNames = new Map<string, string>()
const mediaBlobs = new Map<string, Blob>()
let outAspect = 16 / 9
let outInfo: Extract<Msg, { type: 'output-info' }> | null = null
let outInfoTime = 0
let outWin: Window | null = null
let lastFrame: Frame | null = null
let uiDirty = false
let previewScale = parseFloat(localStorage.getItem('vj3d.preview') ?? '0.75')
let pendingClip: { i: number; at: number } | null = null
let xfAnim: { from: number; to: number; b0: number; beats: number } | null = null
let lastAutoBar = -1
let lastAutoClip = -1
let transition: { from: Scene; to: Scene; t0: number; dur: number } | null = null
let lastStripT = 0
const progLabel = document.querySelector('.prog-label') as HTMLElement

const L = () => show.scene.layers[show.selected]
const markDirty = () => (uiDirty = true)

// ---------------------------------------------------------------- undo / redo (scene only: layers + FX)
const undoStack: string[] = []
const redoStack: string[] = []
let lastSnap = ''
const snap = () => JSON.stringify(show.scene)
const undoBtns: HTMLButtonElement[] = []
function refreshUndo() {
  if (undoBtns[0]) undoBtns[0].disabled = !undoStack.length && snap() === lastSnap
  if (undoBtns[1]) undoBtns[1].disabled = !redoStack.length
}
/** Called when a gesture ends: if the scene changed since the last undo point, record one. */
function commitUndo() {
  const s = snap()
  if (s === lastSnap) return
  if (lastSnap) { undoStack.push(lastSnap); if (undoStack.length > 150) undoStack.shift() }
  redoStack.length = 0
  lastSnap = s
  refreshUndo()
}
function restoreScene(json: string) {
  show.scene = JSON.parse(json)
  lastSnap = json
  transition = null
  rebuildAll(false)
  refreshUndo()
}
function undo() {
  commitUndo()
  const prev = undoStack.pop()
  if (!prev) { toast('Nothing to undo'); return }
  redoStack.push(lastSnap)
  restoreScene(prev)
  toast(`Undo (${undoStack.length} more)`)
}
function redo() {
  const next = redoStack.pop()
  if (!next) { toast('Nothing to redo'); return }
  undoStack.push(lastSnap)
  restoreScene(next)
  toast('Redo')
}
uiHooks.commit = () => commitUndo()
// any click or key that changed the scene becomes an undo point
document.addEventListener('click', () => setTimeout(commitUndo, 0), true)
document.addEventListener('change', () => setTimeout(commitUndo, 0), true)
document.addEventListener('keyup', () => setTimeout(commitUndo, 0), true)

audio.onOnset = (t) => clock.onset(t)

// ---------------------------------------------------------------- engine + link
const monitor = document.getElementById('monitor') as HTMLCanvasElement
monitor.addEventListener('webglcontextlost', (e) => { e.preventDefault(); persist(); setTimeout(() => location.reload(), 500) })
const engine = new Engine(monitor, { thumbs: !location.search.includes('nothumbs'), preserve: !location.search.includes('nopreserve') })
engine.onMediaMeta = (id) => { if (show.scene.layers[show.selected]?.mediaId === id) renderInspector() }
engine.warmup()
;(window as any).__vj = { engine, get show() { return show } }
engine.onWebcamError = (e) => toast(`Webcam: ${e.message}`)

const link = new Link((m) => {
  if (m.type === 'hello') {
    for (const [id, blob] of mediaBlobs) link.send({ type: 'media-add', id, blob })
    link.send({ type: 'scale', scale: show.outScale })
  } else if (m.type === 'output-info') {
    outInfo = m
    outInfoTime = performance.now()
    const a = m.w / Math.max(1, m.h)
    if (Math.abs(a - outAspect) > 0.01) { outAspect = a; layout() }
  }
})

// ---------------------------------------------------------------- layout
const leftCol = document.getElementById('right')!
let showPanes = localStorage.getItem('vj3d.panes') !== '0'
// pane overlays: labels and click targets over the monitor canvas
const panesBtn = el('button', { class: 'pane-btn', title: 'Show / hide the LAYER PREVIEW and OFF-AIR monitors (bigger PROGRAM when hidden)' }, '⧉')
panesBtn.addEventListener('click', (e) => { e.stopPropagation(); showPanes = !showPanes; localStorage.setItem('vj3d.panes', showPanes ? '1' : '0'); layout() })
const progPane = el('div', { class: 'pane prog', title: 'PROGRAM: what the audience sees' }, panesBtn)
const previewName = el('span', { class: 'pane-sub' })
const previewPane = el('div', { class: 'pane preview', title: 'PREVIEW: the selected layer on its own, as it looks before mixing. The audience does not see this.' },
  el('span', { class: 'pane-tag' }, 'LAYER PREVIEW'), previewName)
const nextName = el('span', { class: 'pane-sub' })
const nextPane = el('div', { class: 'pane next', title: 'NEXT: the side the audience does not see now. Click to crossfade to it.' },
  el('span', { class: 'pane-tag' }, 'OFF-AIR SIDE'), nextName)
nextPane.addEventListener('click', () => fadeTo(offAir() === 'A' ? 0 : 1))
queueMicrotask(() => {
  const wrap = document.getElementById('monitor-wrap')!
  wrap.append(progPane, previewPane, nextPane)
  progPane.append(document.querySelector('.prog-label')!, document.getElementById('state-banner')!)
})
const stateBanner = document.getElementById('state-banner')!
function layout() {
  // fit the monitor so master + clip bank stay visible under it
  // the monitor gets what is left once the master row and the whole clip bank fit on screen
  // the media set and the clip bank grow into what is left: measure them at their natural height
  const natural = (n: HTMLElement) => { n.classList.add('measure'); const h = n.offsetHeight; n.classList.remove('measure'); return h }
  const msH = natural(document.getElementById('mediaset')!)
  const clipsH = clipsEl.parentElement === leftCol ? natural(clipsEl) : 0
  const rest = window.innerHeight - top.offsetHeight - master.offsetHeight - clipsH - msH - 26
  const availH = Math.max(160, Math.min(window.innerHeight * 0.62, rest))
  engine.panes = showPanes
  const progFrac = showPanes ? 2 / 3 : 1
  const w = Math.floor(Math.min(leftCol.clientWidth - 8, (availH - 4) / (progFrac / outAspect + 1 / (LAYER_COUNT * 16 / 9))))
  const thumbH = w / LAYER_COUNT / (16 / 9)
  const h = Math.round(Math.round(w * progFrac) / outAspect + thumbH + 4)
  monitor.style.width = `${w}px`
  ;(monitor.parentElement as HTMLElement).style.width = `${w}px`
  monitor.style.height = `${h}px`
  engine.setSize(w, h, Math.max(0.25, previewScale))
  // overlays follow the engine's own layout
  const lay = engine.monitorLayout()
  const place = (n: HTMLElement, r: { x: number; y: number; w: number; h: number }) =>
    Object.assign(n.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` })
  place(progPane, lay.program)
  place(previewPane, lay.preview)
  place(nextPane, lay.next)
  previewPane.style.display = nextPane.style.display = showPanes ? '' : 'none'
  document.documentElement.style.setProperty("--toph", `${top.offsetHeight}px`)
  const labels = document.getElementById('thumb-labels')!
  labels.style.height = `${thumbH}px`
}

// ---------------------------------------------------------------- toast
const toastEl = document.getElementById('toast')!
let toastTimer = 0
function toast(msg: string) {
  toastEl.textContent = msg
  toastEl.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => toastEl.classList.remove('show'), 3500)
}

// ---------------------------------------------------------------- output window
async function openOutput(screen?: any) {
  const url = new URL('output.html', location.href).toString()
  let features = 'popup,width=1280,height=720'
  if (screen) {
    features = `popup,left=${screen.availLeft},top=${screen.availTop},width=${screen.availWidth},height=${screen.availHeight}`
  }
  outWin = window.open(url, 'vj3d-output', features)
  if (!outWin) { toast('Popup blocked: allow popups for this site, then retry.'); return }
  if (screen) {
    // Chrome may ignore the requested position until the permission is granted; move it explicitly.
    try { outWin.moveTo(screen.availLeft, screen.availTop); outWin.resizeTo(screen.availWidth, screen.availHeight) } catch { /* ignore */ }
    toast('Output opened on the selected screen. Double-click it (or press F) for fullscreen.')
  } else {
    toast('Output window opened. Drag it to the projector, then double-click it for fullscreen.')
  }
}

let screens: any[] = []
async function detectScreens(): Promise<any[]> {
  if (!('getScreenDetails' in window)) {
    toast('This browser cannot list screens (use Chrome/Edge). Open the output and drag it to the projector.')
    return []
  }
  try {
    const d = await (window as any).getScreenDetails()
    screens = d.screens
    d.addEventListener?.('screenschange', () => { screens = d.screens; renderScreens() })
    return screens
  } catch (e: any) {
    toast('Screen list refused by the browser. No problem: click Open output, drag the new window onto the projector, then click it once to go fullscreen.')
    return []
  }
}

// ---------------------------------------------------------------- top bar
const top = document.getElementById('top')!
const screenSel = el('select', { class: 'screens', title: 'Where the output opens' }, el('option', { value: '' }, 'New window'))
function renderScreens() {
  screenSel.innerHTML = ''
  screenSel.append(el('option', { value: '' }, 'New window'))
  screens.forEach((s, i) => screenSel.append(el('option', { value: String(i) },
    `${s.label || `Screen ${i + 1}`} ${s.width}×${s.height}${s.isPrimary ? ' (main)' : ''}`)))
  if (screens.length > 1) {
    const ext = screens.findIndex((s) => !s.isPrimary)
    if (ext >= 0) screenSel.value = String(ext)
  }
}
const outStatus = el('span', { class: 'out-status' }, 'no output')
const fpsEl = el('span', { class: 'fps' })

const audioSel = select<AudioSource>([
  { v: 'none', l: 'No audio (BPM clock)' }, { v: 'mic', l: 'Mic / line in' }, { v: 'tab', l: 'Tab / system audio' }, { v: 'file', l: 'Audio file…' }
], () => audio.source, (v) => setAudio(v))
const devSel = el('select', { class: 'dev' })
const fileInput = el('input', { type: 'file', accept: 'audio/*', style: { display: 'none' } }) as HTMLInputElement
fileInput.addEventListener('change', async () => {
  const f = fileInput.files?.[0]
  if (!f) return
  try { await audio.useFile(f); toast(`Playing ${f.name}`) } catch (e: any) { toast(e.message) }
  refreshAll()
})

async function setAudio(v: AudioSource, deviceId?: string) {
  try {
    if (v === 'none') await audio.useNone()
    if (v === 'mic') {
      await audio.useMic(deviceId || devSel.value || undefined)
      await fillDevices()
    }
    if (v === 'tab') await audio.useTab()
    if (v === 'file') { fileInput.click(); return }
  } catch (e: any) {
    toast(`Audio: ${e.message}`)
    await audio.useNone()
  }
  refreshAll()
}
async function fillDevices() {
  const devs = await audio.listInputs()
  const cur = devSel.value
  devSel.innerHTML = ''
  devs.forEach((d, i) => devSel.append(el('option', { value: d.deviceId }, d.label || `Input ${i + 1}`)))
  if (cur) devSel.value = cur
}
devSel.addEventListener('change', () => setAudio('mic', devSel.value))

// ---------------------------------------------------------------- stems (extra stereo inputs)
const stems = loadStemConfs().map((c) => new Stem(c))
const saveStems = () => saveStemConfs(stems.map((s) => s.conf))
const live = new LiveLink()
modExtras.list = () => [
  ...stems.flatMap((s, i) => (s.conf.on || s.conf.deviceId)
    ? STEM_FEATS.map((f) => ({ v: `s${i + 1}.${f}`, l: `${s.conf.name} ${f}` })) : []),
  ...live.slots.flatMap((t, i) => t ? STEM_FEATS.map((f) => ({ v: `l${i + 1}.${f}`, l: `Live ${t.name} ${f}` })) : [])
]
async function startStem(s: Stem) {
  await s.start(await audio.context())
  refreshAll()
}
const stemMeters: HTMLCanvasElement[] = []
function stemRow(s: Stem, i: number) {
  const name = el('input', { class: 'stem-name', value: s.conf.name, maxlength: 16, title: 'Name shown in the modulation menus (e.g. Kick, Bass, Vocals)' }) as HTMLInputElement
  name.addEventListener('change', () => { s.conf.name = name.value.trim() || `Stem ${i + 1}`; saveStems(); renderInspector() })
  const dev = el('select', { class: 'dev' }) as HTMLSelectElement
  const fill = async () => {
    const devs = await audio.listInputs()
    dev.innerHTML = ''
    dev.append(el('option', { value: '' }, '— input —'))
    devs.forEach((d, k) => dev.append(el('option', { value: d.deviceId }, d.label || `Input ${k + 1}`)))
    dev.value = s.conf.deviceId
  }
  dev.addEventListener('focus', fill)
  void fill()
  dev.addEventListener('change', () => {
    s.conf.deviceId = dev.value; saveStems()
    if (s.conf.on) void startStem(s)
    renderInspector()
  })
  const on = button('ON', () => {
    s.conf.on = !s.conf.on; saveStems()
    if (s.conf.on) void startStem(s); else { s.stop(); refreshAll() }
    renderInspector()
  }, undefined, 'small')
  const status = el('span', { class: 'stem-status' })
  const cv = el('canvas', { class: 'stem-meter', width: 60, height: 12 }) as HTMLCanvasElement
  stemMeters[i] = cv
  onRefresh(on, () => { on.classList.toggle('on', s.conf.on); status.textContent = s.status })
  return el('div', { class: 'stem-row' }, el('b', {}, `S${i + 1}`), name, dev, on, cv, status)
}
const stemsPanel = () => [
  el('div', { class: 'pop-note' },
    'Extra stereo inputs, analysed separately (level, bass, mid, high, hit, pan, width). Each one becomes a modulation source: “mod: Kick hit”. ',
    'Chrome reads 2 channels per input, so give each stem its own stereo device: with Ableton, install several BlackHole 2ch (or Loopback devices), ',
    'group them in an aggregate device (Audio MIDI Setup) used as Live’s output, and send each track to its pair of channels.'),
  ...stems.map((s, i) => stemRow(s, i)),
  livePanel()
]
const liveMeters: HTMLCanvasElement[] = []
function livePanel() {
  const conn = button('Connect', () => { live.setOn(!live.on); refreshAll() }, undefined, 'small')
  const status = el('span', { class: 'stem-status' })
  const list = el('div', { class: 'live-list' })
  let shown: string | null = null
  onRefresh(conn, () => {
    conn.classList.toggle('on', live.on)
    conn.textContent = live.on ? 'Connected ✓' : 'Connect'
    status.textContent = live.on && live.status === 'connected' ? `connected · ${live.trackCount} track(s)` : live.status
    const names = live.slots.map((t) => t?.name ?? '').join('|')
    if (names === shown) return
    const first = shown === null
    shown = names
    list.innerHTML = ''
    live.slots.forEach((t, i) => {
      if (!t) return
      const cv = el('canvas', { class: 'stem-meter', width: 60, height: 12 }) as HTMLCanvasElement
      liveMeters[i] = cv
      list.append(el('div', { class: 'stem-row' }, el('b', {}, `L${i + 1}`), el('span', { class: 'live-name' }, t.name), cv))
    })
    if (!first) renderInspector() // new track names in the modulation menus
  })
  return el('div', { class: 'live-panel' },
    el('div', { class: 'pop-row' }, el('b', {}, 'Ableton (Max for Live)'), conn, status),
    el('div', { class: 'pop-note' },
      'No virtual audio device needed: put the “3DSV Send” device on each Live track you want; each one shows up here under its track name (“mod: Live Kick hit”). ',
      el('a', { href: 'm4l/3DSoundViz-M4L.zip', download: '' }, 'Download the device (zip)'), ' · Chrome may ask to allow access to devices on your local network: allow it.'),
    list,
    button('Forget track names', () => { live.clearSlots(); refreshAll() }, undefined, 'small'))
}
// restore stems that were on (Chrome remembers the microphone permission per site)
stems.forEach((s) => { if (s.conf.on && s.conf.deviceId) void startStem(s) })

const meters = el('canvas', { class: 'meters', width: 144, height: 24 }) as HTMLCanvasElement
meters.title = 'Bars: level, bass, mid, high · dots: kick, snare, hat hits · right: stereo field (each band at the place it is heard, low at the bottom). “MONO” = left and right are identical.'
const bpmVal = el('input', { class: 'bpm', type: 'number', min: 40, max: 220, step: 0.1 }) as HTMLInputElement
bpmVal.addEventListener('change', () => {
  clock.setBpm(parseFloat(bpmVal.value) || 120)
  if (clock.autoBpm) toast('Auto BPM turned off: you set the tempo by hand.')
  clock.autoBpm = false; refreshAll()
})
bpmVal.title = 'Tempo. Type a value, scroll to nudge (Shift = 0.1), or tap the TAP button / Space bar'
bpmVal.addEventListener('wheel', (e) => {
  e.preventDefault()
  clock.setBpm(Math.max(40, Math.min(220, clock.bpm - Math.sign(e.deltaY) * (e.shiftKey ? 0.1 : 1))))
  clock.autoBpm = false; bpmVal.blur(); refreshAll()
}, { passive: false })
onRefresh(bpmVal, () => { if (document.activeElement !== bpmVal) bpmVal.value = clock.bpm.toFixed(1) })
const beatLed = el('span', { class: 'led' })
const midiBtn = el('button', { class: 'midi' }, 'MIDI learn')
midiBtn.addEventListener('click', async () => {
  if (!midi.available) {
    const ok = await midi.init()
    if (!ok) { toast('Web MIDI not available (use Chrome/Edge, allow MIDI).'); return }
    toast(`MIDI inputs: ${midi.inputs.join(', ') || 'none found'}`)
  }
  learnHook.active = !(learnHook.active && learnKind === 'midi')
  learnKind = 'midi'; keyBtn.classList.remove('on'); keyLearning = null
  midi.learning = null
  document.body.classList.toggle('learning', learnHook.active)
  midiBtn.classList.toggle('on', learnHook.active)
  if (learnHook.active) toast('MIDI learn: click a control, then move a knob/press a pad. Click MIDI learn again to finish.')
})
// ---- free keyboard mapping (Modul8-style): any key → any control. Stored per browser.
const KEYMAP = 'vj3d.keymap.v1'
let keymap: Record<string, string> = {}
try { keymap = JSON.parse(localStorage.getItem(KEYMAP) || '{}') } catch { keymap = {} }
let learnKind: 'midi' | 'key' = 'midi'
let keyLearning: { id: string; node: HTMLElement } | null = null
const keyToggles = new Map<string, boolean>()
const keyLabel = (code: string) => (code.startsWith('Shift+') ? '⇧' : '') + code.replace(/^Shift\+/, '').replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'num ').replace(/^Arrow/, '')
const keyFor = (id: string) => Object.keys(keymap).find((k) => keymap[k] === id) ?? null
/** A readable name for a control id, taken from the control itself (“Layer 1 · Brightness”). */
const keyNames: Record<string, string> = (() => { try { return JSON.parse(localStorage.getItem('vj3d.keynames') || '{}') } catch { return {} } })()
function niceId(id: string) {
  if (keyNames[id]) return keyNames[id]
  const n = document.querySelector(`[data-midi="${CSS.escape(id)}"]`) as HTMLElement | null
  let lab = n ? (n.getAttribute('aria-label') || n.querySelector('[aria-label]')?.getAttribute('aria-label') || n.textContent || '').replace(/\s+/g, ' ').trim() : ''
  if (lab.length > 28) lab = ''
  const m = /^L(\d)\.(.+)$/.exec(id)
  if (!lab) lab = m ? m[2] : id.startsWith('clip.') ? `clip ${+id.slice(5) + 1}` : id
  return m ? `Layer ${m[1]} · ${lab}` : lab
}
const keyCode = (e: KeyboardEvent) => (e.shiftKey ? 'Shift+' : '') + e.code
const keyBtn = el('button', { class: 'midi' }, 'Key learn')
keyBtn.title = 'Assign any key to any fader, button or clip'
function setKeyLearn(on: boolean) {
  if (learnHook.active) midiBtn.classList.remove('on')
  learnKind = 'key'; learnHook.active = on; keyLearning = null; midi.learning = null
  document.body.classList.toggle('learning', on)
  keyBtn.classList.toggle('on', on)
  if (on) toast('Key learn: click a control, then press the key for it (Esc removes its key). Click Key learn again to finish.')
  else { document.querySelectorAll('.learn-target').forEach((n) => n.classList.remove('learn-target')); toast(`${Object.keys(keymap).length} custom key(s) saved.`) }
  learnBar.classList.toggle('on', on)
  refreshAll()
  if (tab === 'mod') renderInspector()
}
keyBtn.addEventListener('click', () => setKeyLearn(!(learnHook.active && learnKind === 'key')))
const learnBar = el('div', { class: 'learn-bar' },
  el('b', {}, 'KEY LEARN'), el('span', {}, 'click a control, then press its key · controls do not fire while learning'),
  el('button', { class: 'done' }, 'Done (Esc)'))
learnBar.querySelector('.done')!.addEventListener('click', () => setKeyLearn(false))
document.body.append(learnBar)
function keyLearned(e: KeyboardEvent) {
  const { id } = keyLearning!
  keyLearning = null
  document.querySelectorAll('.learn-target').forEach((n) => n.classList.remove('learn-target'))
  if (e.key !== 'Escape') {
    for (const k of Object.keys(keymap)) if (keymap[k] === id) delete keymap[k]
    const code = keyCode(e)
    if (keymap[code]) toast(`${keyLabel(code)} moved from “${niceId(keymap[code])}” to “${niceId(id)}”`)
    else toast(`Key ${keyLabel(code)} → ${niceId(id)}`)
    keymap[code] = id
  } else toast(`No change for “${niceId(id)}”`)
  localStorage.setItem(KEYMAP, JSON.stringify(keymap))
  showMidiMapped()
  if (tab === 'mod') renderInspector()
}
/** Fire a mapped key. Buttons trigger; faders toggle between 0 and full. Returns true when the key is mapped. */
function fireKey(e: KeyboardEvent) {
  const id = keymap[keyCode(e)]
  const t = id ? midi.targets.get(id) : null
  if (!t) return false
  e.preventDefault()
  if (t.trigger) t.trigger()
  else if (t.set) { const on = !keyToggles.get(id); keyToggles.set(id, on); t.set(on ? 1 : 0) }
  refreshAll()
  return true
}

learnHook.pick = (id, node) => {
  if (learnKind === 'key') {
    keyLearning = { id, node }
    delete keyNames[id]; keyNames[id] = niceId(id); localStorage.setItem('vj3d.keynames', JSON.stringify(keyNames))
    document.querySelectorAll('.learn-target').forEach((n) => n.classList.remove('learn-target'))
    node.classList.add('learn-target')
    toast(`Press a key for “${niceId(id)}” (Esc = cancel)…`)
    return
  }
  midi.learning = id
  document.querySelectorAll('.learn-target').forEach((n) => n.classList.remove('learn-target'))
  node.classList.add('learn-target')
  toast(`Waiting for MIDI for “${id}”…`)
}
midi.onLearned = (id, key) => {
  toast(`Mapped ${key} → ${id}`)
  document.querySelectorAll('.learn-target').forEach((n) => n.classList.remove('learn-target'))
  showMidiMapped()
}
function showMidiMapped() {
  document.querySelectorAll('[data-midi]').forEach((n) => {
    const h = n as HTMLElement, id = h.dataset.midi!
    h.classList.toggle('mapped', !!midi.keyFor(id))
    const k = keyFor(id)
    if (k) { if (!h.dataset.userKey && h.dataset.key) h.dataset.origKey = h.dataset.key; h.dataset.key = keyLabel(k); h.dataset.userKey = '1' }
    else if (h.dataset.userKey) {
      if (h.dataset.origKey) h.dataset.key = h.dataset.origKey; else delete h.dataset.key
      delete h.dataset.userKey; delete h.dataset.origKey
    }
  })
}
midi.onActivity = () => { midiBtn.classList.add('act'); setTimeout(() => midiBtn.classList.remove('act'), 80) }

const showFile = el('input', { type: 'file', accept: '.json,application/json', style: { display: 'none' } }) as HTMLInputElement
showFile.addEventListener('change', async () => {
  const f = showFile.files?.[0]
  if (!f) return
  try {
    show = normalizeShow(JSON.parse(await f.text()))
    clock.setBpm(show.bpm)
    rebuildAll()
    toast(`Loaded ${f.name}`)
  } catch (e: any) { toast(`Could not load: ${e.message}`) }
})

// Perform mode: hides editing panels, keeps preview, mixer faders, clips, FX and panic controls big.
const modeBtn = el('button', { class: 'mode', title: 'Switch between Edit (everything) and Perform (only what you need live). Key: `' })
function setPerform(on: boolean) {
  document.body.classList.toggle('perform', on)
  // Modul8-style fixed zones: in Perform the clip bank takes the centre (where the layer panels are in Edit)
  const slot = document.getElementById('perf-slot')!, ms = document.getElementById('mediaset')!
  if (on && clipsEl.parentElement !== slot) slot.append(clipsEl)
  else if (!on && clipsEl.parentElement !== leftCol) leftCol.insertBefore(clipsEl, ms)
  // two-segment switch: the active mode is filled, the other one is plain text
  modeBtn.innerHTML = `<span class="mseg${on ? '' : ' act'}">✎ Edit</span><span class="mseg${on ? ' act' : ''}">● Perform</span>`
  modeBtn.setAttribute('aria-label', on ? 'Mode: Perform (click for Edit)' : 'Mode: Edit (click for Perform)')
  modeBtn.classList.toggle('on', on)
  localStorage.setItem('vj3d.perform', on ? '1' : '0')
  requestAnimationFrame(layout)
}
modeBtn.addEventListener('click', () => setPerform(!document.body.classList.contains('perform')))

undoBtns.push(button('↶', undo, undefined, 'undo'), button('↷', redo, undefined, 'undo'))
undoBtns[0].title = 'Undo the last change to layers or FX (Ctrl/Cmd + Z)'; undoBtns[0].setAttribute('aria-label', 'Undo')
undoBtns[1].title = 'Redo (Ctrl/Cmd + Shift + Z)'; undoBtns[1].setAttribute('aria-label', 'Redo')
// two clicks instead of a browser dialog, so a stray click never wipes the show
let newShowArmed = 0
const newShowBtn = button('New show', () => {
  if (performance.now() - newShowArmed > 3000) {
    newShowArmed = performance.now()
    newShowBtn.textContent = 'Click again: clears layers, FX and clips'
    newShowBtn.classList.add('armed')
    setTimeout(() => { newShowBtn.textContent = 'New show'; newShowBtn.classList.remove('armed') }, 3000)
    return
  }
  newShowArmed = 0
  newShowBtn.textContent = 'New show'; newShowBtn.classList.remove('armed')
  show = defaultShow(); rebuildAll(); toast('New show (Ctrl/Cmd + Z brings the layers back)')
})
newShowBtn.title = 'Start from the default show: layers, FX and clips are cleared'

// ---------------------------------------------------------------- shortcut badges + pop-up menus
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform)
const MOD = IS_MAC ? '⌘' : 'Ctrl+'
/** Show a key badge on a control (toggle with the ⌨ setting) and add it to its tooltip. */
function kbd<T extends HTMLElement>(node: T, key: string): T {
  node.dataset.key = key
  node.title = `${node.title ? node.title + ' ' : ''}(key: ${key})`
  return node
}
function setKeysShown(on: boolean) {
  document.body.classList.toggle('hide-keys', !on)
  localStorage.setItem('vj3d.keys', on ? '1' : '0')
}
setKeysShown(localStorage.getItem('vj3d.keys') !== '0')

function menu(label: string, title: string, ...items: (Node | null)[]) {
  const btn = el('button', { class: 'menu-btn', title }, label)
  const pop = el('div', { class: 'pop' }, ...items)
  const wrap = el('div', { class: 'menu' }, btn, pop)
  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    document.querySelectorAll('.menu.open').forEach((m) => { if (m !== wrap) m.classList.remove('open') })
    wrap.classList.toggle('open')
  })
  pop.addEventListener('click', (e) => e.stopPropagation())
  return wrap
}
document.addEventListener('click', () => document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open')))
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open')) })

const fullscreenBtn = button('Fullscreen', () => {
  link.send({ type: 'cmd', cmd: 'fullscreen' })
  setTimeout(() => {
    if (!outInfo || performance.now() - outInfoTime > 2500) toast('No output window open yet: click Open output first.')
    else if (!outInfo.fullscreen) toast('The browser needs one click on the output window itself: double-click it (or press F there) to go fullscreen.')
  }, 1300)
})
// ---------------------------------------------------------------- installable app (PWA)
let installEvt: any = null
const installBtn = button('⬇ Install as an app', async () => {
  if (!installEvt) {
    toast(IS_MAC && /Safari/.test(navigator.userAgent) && !/Chrome/.test(navigator.userAgent)
      ? 'Safari: File ▸ Add to Dock to install.' : 'Use the install icon in the address bar (Chrome / Edge) to install.')
    return
  }
  installEvt.prompt()
  await installEvt.userChoice.catch(() => null)
  installEvt = null
})
installBtn.title = 'Install 3DSoundViz as an app: own window, dock icon, works offline'
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; installBtn.classList.add('ready') })
window.addEventListener('appinstalled', () => { installBtn.style.display = 'none'; toast('Installed: open 3DSoundViz from your apps') })
if (matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: window-controls-overlay)').matches) installBtn.style.display = 'none'
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}))
}

const keysToggle = toggle('Show shortcut keys on buttons', () => !document.body.classList.contains('hide-keys'), (v) => setKeysShown(v))
onRefresh(devSel, () => { devSel.style.display = audio.source === 'mic' ? '' : 'none' })

top.append(
  el('div', { class: 'brand' }, el('b', {}, '3D'), 'SoundViz', el('small', {}, ' VJ')),
  el('div', { class: 'grp' },
    kbd(button('Open output', () => openOutput(screens[parseInt(screenSel.value)]), undefined, 'primary'), 'O'),
    fullscreenBtn,
    outStatus,
    menu('⋯', 'More output options',
      el('div', { class: 'pop-row' }, el('span', { class: 'lbl' }, 'Open on'), screenSel),
      button('Find screens', async () => { await detectScreens(); renderScreens(); if (screens.length) toast(`${screens.length} screen(s) found`) }),
      button('Identify (shows “OUTPUT” on the projector)', () => { link.send({ type: 'cmd', cmd: 'identify' }); toast(outInfo ? 'The output window shows “OUTPUT” for 2 s: look at the projector.' : 'No output window open.') }),
      el('div', { class: 'pop-row' }, el('span', { class: 'lbl' }, 'Output resolution'),
        select([{ v: 1, l: '100%' }, { v: 0.75, l: '75%' }, { v: 0.5, l: '50%' }], () => show.outScale,
          (v) => { show.outScale = v; link.send({ type: 'scale', scale: v }) })),
      button('Close output window', () => link.send({ type: 'cmd', cmd: 'close' })))),
  el('div', { class: 'grp edit-only' }, el('span', { class: 'lbl' }, 'Audio'), audioSel, devSel, fileInput,
    slider({ label: 'Gain', get: () => audio.gain / 3, set: (v) => (audio.gain = v * 3), def: 1 / 3, fmt: (v) => `${(v * 3).toFixed(1)}×`, cls: 'mini', id: 'audio.gain' }),
    meters,
    menu('Stems', 'Extra inputs: analyse up to 4 stereo stems (e.g. Ableton tracks via BlackHole) and use each one as a modulation source', ...stemsPanel())),
  el('div', { class: 'grp' }, el('span', { class: 'lbl' }, 'BPM'), bpmVal, beatLed,
    kbd(button('TAP', () => { clock.tap(performance.now() / 1000); refreshAll() }, 'tap', 'tap'), 'Space'),
    button('½', () => { clock.setBpm(clock.bpm / 2); refreshAll() }, undefined, 'edit-only'),
    button('×2', () => { clock.setBpm(clock.bpm * 2); refreshAll() }, undefined, 'edit-only'),
    kbd(button('Sync', () => clock.resync(), 'resync'), '↵'),
    toggle('Auto', () => clock.autoBpm, (v) => (clock.autoBpm = v), 'autobpm')),
  el('div', { class: 'grp grow' }),
  el('div', { class: 'grp' },
    undoBtns[0], undoBtns[1],
    modeBtn,
    menu('☰', 'Show, MIDI and settings',
      el('div', { class: 'pop-title' }, 'Show'),
      button('Save show to a file', () => {
        persist()
        const blob = new Blob([JSON.stringify(show, null, 1)], { type: 'application/json' })
        const name = `vj-show-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`
        const a = el('a', { href: URL.createObjectURL(blob), download: name })
        a.click()
        toast(`Show saved as “${name}” in your Downloads folder.`)
      }),
      button('Load show…', () => showFile.click()), showFile,
      newShowBtn,
      installBtn,
      el('div', { class: 'pop-title' }, 'Controllers'),
      midiBtn, keyBtn,
      el('div', { class: 'pop-title' }, 'Display'),
      keysToggle,
      toggle('Compact layer strips', () => document.body.classList.contains('compact'), (v) => { document.body.classList.toggle('compact', v); localStorage.setItem('vj3d.compact', v ? '1' : '0'); requestAnimationFrame(layout) }),
      toggle('PREVIEW and NEXT monitors beside PROGRAM', () => showPanes, (v) => { showPanes = v; localStorage.setItem('vj3d.panes', v ? '1' : '0'); layout() }),
      el('div', { class: 'pop-row' }, el('span', { class: 'lbl' }, 'Monitor quality'),
        select([{ v: 1, l: 'HQ' }, { v: 0.75, l: '75%' }, { v: 0.5, l: '50%' }, { v: 0, l: 'off' }], () => previewScale,
          (v) => { previewScale = v; localStorage.setItem('vj3d.preview', String(v)); layout() })),
      fpsEl),
    button('?', () => document.getElementById('help')!.classList.toggle('open'), undefined, 'help-btn'))
)
undoBtns.forEach((b) => b.classList.add('icon'))

// ---------------------------------------------------------------- master + clips (left column)
const master = document.getElementById('master')!
const xfader = slider({ label: 'Crossfader', get: () => show.crossfade, set: (v) => (show.crossfade = v), id: 'crossfade', def: 0.5, fmt: () => '', cls: 'xfader', abs: true })
xfader.querySelector('.track')!.setAttribute('title', 'Crossfader: left = side A layers, right = side B layers. In the middle BOTH sides are at full strength (like Modul8), so the layers higher in the mixer (B: 4–6) cover the ones below. Drag, click, ← / →, or double-click for the middle.')
const xfA = el('div', { class: 'xf-lvl a' }, el('i'), el('span'))
const xfB = el('div', { class: 'xf-lvl b' }, el('i'), el('span'))
function xfLevels() {
  const wA = Math.min(1, 2 * (1 - show.crossfade)), wB = Math.min(1, 2 * show.crossfade)
  ;(xfA.firstChild as HTMLElement).style.height = `${wA * 100}%`
  ;(xfB.firstChild as HTMLElement).style.height = `${wB * 100}%`
  ;(xfA.lastChild as HTMLElement).textContent = `${Math.round(wA * 100)}`
  ;(xfB.lastChild as HTMLElement).textContent = `${Math.round(wB * 100)}`
  xfA.title = `Side A strength: ${Math.round(wA * 100)}%`; xfB.title = `Side B strength: ${Math.round(wB * 100)}%`
}
master.append(
  el('div', { class: 'row' },
    xfA,
    kbd(button('A', () => fadeTo(0), 'xf.a', 'ab a'), '←'),
    xfader,
    kbd(button('B', () => fadeTo(1), 'xf.b', 'ab b'), '→'),
    xfB),
  el('div', { class: 'row' },
    slider({ label: 'Master', get: () => show.master, set: (v) => (show.master = v), id: 'master', def: 1 }),
    slider({ label: 'Speed (all layers)', get: () => show.masterSpeed ?? 0.5, set: (v) => (show.masterSpeed = v), id: 'speed', def: 0.5, fmt: (v) => `${speedRate(v).toFixed(2)}×` }),
    kbd(toggle('BLACKOUT', () => show.blackout, (v) => (show.blackout = v), 'blackout', 'danger'), 'B'),
    kbd(toggle('FREEZE', () => show.freeze, (v) => (show.freeze = v), 'freeze'), 'Z'),
    kbd(toggle('STROBE', () => show.scene.fx.strobe, (v) => (show.scene.fx.strobe = v), 'strobe'), 'X'),
    select([{ v: 0.25, l: 'strobe ¼ beat' }, { v: 0.5, l: 'strobe ½ beat' }, { v: 1, l: 'strobe 1 beat' }, { v: 2, l: 'strobe 2 beats' }], () => show.scene.fx.strobeDiv, (v) => (show.scene.fx.strobeDiv = v)),
    )
)

// ---------------------------------------------------------------- gesture recording (Modul8 record / play)
// Records every change to the layers, FX and crossfader, then plays it back (looping or once).
// Kept in memory until the page reloads.
type Take = { t: number; s: string; xf: number }[]
let rec: { t0: number; frames: Take; last: string; lastXf: number; lastT: number } | null = null
let take: Take | null = null
let play: { t0: number; i: number } | null = null
let playLoop = true
const REC_MAX = 10 * 60 * 1000
const recTime = el('span', { class: 'rec-time', title: 'Length of the recorded take' })
function recStart() {
  play = null
  rec = { t0: performance.now(), frames: [], last: '', lastXf: -1, lastT: -1e9 }
  toast('Recording your gestures: faders, FX, crossfader, visuals. Press ■ to stop.')
  refreshAll()
}
function recStop() {
  if (rec) {
    if (rec.frames.length) rec.frames.push({ t: performance.now() - rec.t0, s: rec.last, xf: rec.lastXf })
    take = rec.frames.length ? rec.frames : take
    rec = null
    if (take) toast(`Take recorded: ${(take[take.length - 1].t / 1000).toFixed(1)} s. Press ▶ to play it back.`)
  }
  if (play) { play = null; toast('Playback stopped') }
  refreshAll()
}
function recPlay() {
  if (!take) { toast('Nothing recorded yet: press ● first'); return }
  rec = null
  play = { t0: performance.now(), i: -1 }
  refreshAll()
}
function stepRec(now: number) {
  if (rec) {
    if (now - rec.lastT < 33) return
    rec.lastT = now
    const s = snap()
    if (s !== rec.last || show.crossfade !== rec.lastXf) {
      rec.frames.push({ t: now - rec.t0, s, xf: show.crossfade }); rec.last = s; rec.lastXf = show.crossfade
    }
    if (now - rec.t0 > REC_MAX) { recStop(); toast('Recording stopped at 10 minutes') }
  } else if (play && take) {
    const el = now - play.t0
    let i = play.i
    while (i + 1 < take.length && take[i + 1].t <= el) i++
    if (i !== play.i && i >= 0) {
      const gens = show.scene.layers.map((l) => l.gen + l.mediaId).join()
      show.scene = JSON.parse(take[i].s); show.crossfade = take[i].xf
      play.i = i
      if (show.scene.layers.map((l) => l.gen + l.mediaId).join() !== gens) rebuildAll(false); else uiDirty = true
    }
    if (el > take[take.length - 1].t) {
      if (playLoop) play = { t0: now, i: -1 }
      else { play = null; refreshAll() }
    }
  }
}
const recBtn = button('●', () => (rec ? recStop() : recStart()), 'rec', 'rec-btn')
recBtn.title = 'Record your gestures (faders, FX, crossfader, visuals). Click again or ■ to stop.'
const playBtn = button('▶', () => (play ? recStop() : recPlay()), 'rec.play', 'rec-btn')
playBtn.title = 'Play the recorded take back'
const stopBtn = button('■', () => recStop(), 'rec.stop', 'rec-btn')
stopBtn.title = 'Stop recording / playback'
const loopBtn = toggle('⟳', () => playLoop, (v) => (playLoop = v), undefined, 'rec-btn')
loopBtn.title = 'Loop the take'
onRefresh(recBtn, () => {
  recBtn.classList.toggle('on', !!rec); playBtn.classList.toggle('on', !!play)
  const len = rec ? (performance.now() - rec.t0) / 1000 : take ? take[take.length - 1].t / 1000 : 0
  recTime.textContent = rec ? `REC ${len.toFixed(0)} s` : take ? `${len.toFixed(1)} s` : ''
})
master.append(el('div', { class: 'row rec-row', title: 'Gesture recorder' }, el('span', { class: 'lbl' }, 'Gestures'), recBtn, playBtn, stopBtn, loopBtn, recTime))

const clipsEl = document.getElementById('clips')!
const CLIP_KEYS = 'qwertyuiasdfghjk'
const autoCountdown = el('span', { class: 'countdown' })
function renderClips() {
  clipsEl.innerHTML = ''
  clipsEl.append(el('div', { class: 'clips-head' },
    el('span', { class: 'clips-title', title: 'Click an empty pad to store the look · click a full pad to launch it · Shift-click: overwrite · Alt-click: clear · right-click: rename · Shift + key: store' },
      el('b', {}, 'Clips'), show.clips.some((c) => c.scene) ? ' ⓘ' : ' — click an empty pad to store the current look'),
    show.clips.some((c) => c.scene) ? null : button('Fill 8 pads with starter looks', fillStarterClips, undefined, 'starter'),
    el('span', { class: 'trans' }, slider({ label: 'Fade', get: () => show.transition / 8, set: (v) => (show.transition = v * 8), fmt: (v) => `${(v * 8).toFixed(1)}s`, def: 0, cls: 'mini', id: 'transition' }))),
    el('div', { class: 'row auto-row' },
      el('span', { class: 'lbl' }, 'Launch'),
      select([{ v: 0, l: 'now' }, { v: 1, l: 'next beat' }, { v: 4, l: 'next bar' }], () => show.quantize, (v) => (show.quantize = v)),
      kbd(toggle('AUTOPILOT', () => show.autopilot.on, (v) => { show.autopilot.on = v; lastAutoBar = Math.floor(clock.beats / 4) }, 'autopilot', 'auto'), 'P'),
      autoCountdown,
      el('span', { class: 'lbl' }, 'every'),
      select([2, 4, 8, 16, 32].map((b) => ({ v: b, l: `${b} bars` })), () => show.autopilot.bars, (v) => (show.autopilot.bars = v)),
      select([{ v: 'random', l: 'random looks' }, { v: 'clips', l: 'stored clips' }] as const, () => show.autopilot.mode, (v) => (show.autopilot.mode = v)),
      kbd(button('Random look', () => randomLook(false), 'randomlook'), 'N')))
  const grid = el('div', { class: 'clip-grid' })
  show.clips.forEach((c, i) => {
    const b = el('button', { class: `clip ${c.scene ? 'full' : ''}`, title: c.name },
      c.thumb ? el('img', { src: c.thumb }) : null,
      el('span', { class: 'key' }, CLIP_KEYS[i].toUpperCase()),
      el('span', { class: 'name' }, c.scene ? c.name : ''),
      c.scene ? el('span', { class: 'edit', title: 'Rename this pad' }, '✎') : null)
    b.dataset.midi = `clip.${i}`
    b.addEventListener('pointerdown', (e) => {
      if (learnHook.active) { e.preventDefault(); learnHook.pick(`clip.${i}`, b); return }
    })
    b.addEventListener('contextmenu', (e) => { e.preventDefault(); if (c.scene) renameClip(i) })
    b.addEventListener('click', (e) => {
      if (learnHook.active) return
      if ((e.target as HTMLElement).classList.contains('edit')) { renameClip(i); return }
      if (e.altKey) { show.clips[i] = { name: `Clip ${i + 1}`, scene: null, thumb: null }; renderClips(); return }
      if (e.shiftKey || !c.scene) storeClip(i)
      else recallClip(i)
    })
    grid.append(b)
  })
  clipsEl.append(grid)
  showMidiMapped()
  requestAnimationFrame(layout)
}

function renameClip(i: number) {
  const c = show.clips[i]
  const inp = el('input', { type: 'text', class: 'rename-in', value: c.name, maxlength: '24' }) as HTMLInputElement
  const bar = el('div', { class: 'rename-bar' }, el('span', {}, `Name of pad ${CLIP_KEYS[i].toUpperCase()}:`), inp,
    el('span', { class: 'hint' }, 'Enter = save · Esc = cancel'))
  const done = (ok: boolean) => {
    if (!bar.isConnected) return
    if (ok && inp.value.trim()) c.name = inp.value.trim()
    persist(); renderClips()
  }
  inp.addEventListener('keydown', (ev) => { ev.stopPropagation(); if (ev.key === 'Enter') done(true); if (ev.key === 'Escape') done(false) })
  inp.addEventListener('blur', () => done(true))
  clipsEl.querySelector('.clip-grid')!.before(bar)
  inp.focus(); inp.select()
}

/** A readable default name: what the audience sees, e.g. “Tunnel + Spectrum Bars”. */
function lookName(): string {
  const f = lastFrame
  const names = show.scene.layers
    .map((l, k) => ({ l, a: f?.layers[k]?.opacity ?? l.opacity }))
    .filter((x) => x.l.gen && !x.l.mute && x.a > 0.05)
    .sort((a, b) => b.a - a.a)
    .map((x) => genById(x.l.gen)?.name ?? x.l.gen)
  if (!names.length) return 'Black'
  return names.slice(0, 2).join(' · ') + (names.length > 2 ? ` +${names.length - 2}` : '')
}

function markPending() {
  clipsEl.querySelectorAll('.clip').forEach((b, k) => b.classList.toggle('pending', pendingClip?.i === k))
}

/** Off-air group = the one the crossfader is away from. */
const offAir = (): 'A' | 'B' => (show.crossfade < 0.5 ? 'B' : 'A')

/** Build a random look on the off-air group, then (optionally) crossfade to it over `beats`. */
/** Crossfade to a side over the clip Fade time (or 1 beat when Fade is 0). Shift-click/double press = cut. */
function fadeTo(to: number) {
  const secs = show.transition > 0.05 ? show.transition : 240 / clock.bpm
  xfAnim = { from: show.crossfade, to, b0: clock.beats, beats: (secs * clock.bpm) / 60 }
}

function randomLook(fade: boolean, beats = 4) {
  const g = offAir()
  randomizeScene(show.scene, g)
  rebuildAll(false)
  if (fade) xfAnim = { from: show.crossfade, to: g === 'B' ? 1 : 0, b0: clock.beats, beats }
  else toast(`New look prepared on side ${g} (off air): check it in the NEXT monitor, then press ${g} to fade it in.`)
}

function grabThumb(): string | null {
  const r = engine.programRect()
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const c = document.createElement('canvas')
  c.width = 160; c.height = 90
  try {
    c.getContext('2d')!.drawImage(monitor, r.x * dpr, r.y * dpr, r.w * dpr, r.h * dpr, 0, 0, 160, 90)
    return c.toDataURL('image/jpeg', 0.6)
  } catch { return null }
}

/** First run: put 8 ready-made looks on the empty pads, so Perform has something to launch.
 *  Each look is a random set of visuals on one side (A or B, alternating), stored with that side on air.
 *  Built on copies: nothing the audience sees changes. Thumbnails are the visuals' library pictures. */
function fillStarterClips() {
  let n = 0
  show.clips.forEach((c, i) => {
    if (c.scene || n >= 8) return
    const side: 'A' | 'B' = n % 2 ? 'B' : 'A'
    const scene = clone(show.scene)
    randomizeScene(scene, side)
    const used = scene.layers.filter((l) => l.group === side && l.gen && l.opacity > 0.05)
    if (!used.length) return
    const names = used.map((l) => genById(l.gen)?.name ?? l.gen)
    show.clips[i] = { name: names.slice(0, 2).join(' · ') + (names.length > 2 ? ` +${names.length - 2}` : ''), scene, thumb: `gen-thumbs/${used[0].gen}.jpg`, xf: side === 'A' ? 0 : 1 }
    n++
  })
  renderClips(); persist()
  toast(n ? `${n} starter looks stored on the pads: click one (or press its key) to launch it. Shift-click a pad to overwrite it with your own look.` : 'No free visuals to build looks from: put visuals on layers first.')
}

function storeClip(i: number) {
  show.clips[i] = { name: lookName(), scene: clone(show.scene), thumb: grabThumb(), xf: show.crossfade }
  renderClips()
  toast(`Stored on pad ${CLIP_KEYS[i].toUpperCase()}: “${show.clips[i].name}” (✎ on the pad to rename)`)
  persist()
}

/** Launch a clip, waiting for the next beat or bar when quantize is on. */
function recallClip(i: number, now = false) {
  const c = show.clips[i]
  if (!c.scene) return
  if (!now && show.quantize > 0) {
    const q = show.quantize
    pendingClip = { i, at: Math.ceil((clock.beats + 0.001) / q) * q }
    markPending()
    toast(`Pad ${CLIP_KEYS[i].toUpperCase()} queued: launches on the next ${q === 4 ? 'bar' : 'beat'} (blinking)`)
    return
  }
  pendingClip = null
  markPending()
  toast(`Pad ${CLIP_KEYS[i].toUpperCase()} launched: “${c.name}”`)
  // the look comes back with its crossfader position, so what you stored is what the audience sees
  if (c.xf !== undefined && Math.abs(c.xf - show.crossfade) > 0.01) {
    if (show.transition > 0.05) fadeTo(c.xf); else show.crossfade = c.xf
  }
  const target = normalizeScene(clone(c.scene))
  if (show.transition > 0.05) {
    // switch generators now, fade numbers over the transition time
    const from = clone(show.scene)
    show.scene.layers.forEach((l, k) => {
      const t = target.layers[k]
      if (l.gen !== t.gen) { from.layers[k].opacity = 0; l.opacity = 0 }
      Object.assign(l, { gen: t.gen, mediaId: t.mediaId, text: t.text, blend: t.blend, group: t.group, mute: t.mute, solo: t.solo, mirror: t.mirror, invert: t.invert, off: { ...t.off } })
      l.p.forEach((p, j) => (p.mod = { ...t.p[j].mod }))
    })
    transition = { from, to: target, t0: performance.now(), dur: show.transition * 1000 }
  } else {
    show.scene = target
    transition = null
  }
  rebuildAll(false)
}

// ---------------------------------------------------------------- mixer (6 strips)
const BLEND_LABEL: Record<string, string> = {
  normal: 'normal (covers)', add: 'add (brighter)', screen: 'screen (light)', multiply: 'multiply (darker)',
  difference: 'difference', overlay: 'overlay', lighten: 'lighten', darken: 'darken'
}
const BLEND_SHORT: Record<string, string> = {
  normal: 'normal', add: 'add', screen: 'screen', multiply: 'multiply', difference: 'diff', overlay: 'overlay', lighten: 'lighten', darken: 'darken'
}
const mixer = document.getElementById('mixer')!
const rowThumbs: HTMLCanvasElement[] = []
/** Copy each layer's monitor thumbnail into its row (cheap 2D blits, every few frames). */
function drawRowThumbs() {
  const lay = engine.monitorLayout()
  const k = monitor.width / Math.max(1, monitor.clientWidth)
  const tw = monitor.clientWidth / LAYER_COUNT
  rowThumbs.forEach((c, i) => {
    const g = c.getContext('2d'); if (!g) return
    const l = show.scene.layers[i]
    if (!l?.gen) { g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height); return }
    g.drawImage(monitor, (i * tw + 1) * k, 0, (tw - 2) * k, lay.thumbH * k, 0, 0, c.width, c.height)
  })
}
let thumbN = 0
function renderMixer() {
  mixer.innerHTML = ''
  show.scene.layers.forEach((_, i) => {
    const l = () => show.scene.layers[i]
    const name = el('div', { class: 'gen-name' })
    onRefresh(name, () => {
      const m = l().gen === 'media' && l().mediaId ? mediaNames.get(l().mediaId) : ''
      name.textContent = m ? m.replace(/\.[a-z0-9]+$/i, '') : genById(l().gen)?.name ?? '— empty —'
      name.title = m ? `Media: ${m}` : ''
    })
    // one compact row per layer (Modul8 layer list): thumbnail, number, name, state, M / S / side, opacity, blend
    const thumb = el('canvas', { class: 'lthumb', width: '64', height: '36' })
    rowThumbs[i] = thumb
    const strip = el('div', { class: 'strip lrow' },
      thumb,
      el('div', { class: 'lrow-main' },
        el('div', { class: 'lrow-top' }, el('span', { class: 'num' }, String(i + 1)), name,
          el('div', { class: 'btns' },
            toggle('M', () => l().mute, (v) => (l().mute = v), `L${i + 1}.mute`, 'mute'),
            toggle('S', () => l().solo, (v) => (l().solo = v), `L${i + 1}.solo`, 'solo'),
            toggle(l().group, () => l().group === 'B', (v) => (l().group = v ? 'B' : 'A'), `L${i + 1}.group`, 'grp'))),
        el('div', { class: 'air' }),
        el('div', { class: 'lrow-bot' },
          slider({ label: '', get: () => l().opacity, set: (v) => (l().opacity = v), id: `L${i + 1}.opacity`, def: 1, cls: 'lop' }),
          select(BLEND_MODES.map((b) => ({ v: b, l: BLEND_SHORT[b], t: BLEND_LABEL[b] })), () => l().blend, (v) => (l().blend = v), 'blend'))))
    ;(strip.querySelector('.lop .track') as HTMLElement).setAttribute('aria-label', `Layer ${i + 1} opacity`)
    const grpBtn = strip.querySelector('.grp') as HTMLButtonElement
    onRefresh(grpBtn, () => { grpBtn.textContent = l().group; grpBtn.dataset.g = l().group })
    grpBtn.title = 'Crossfader side: A or B (click to switch)'
    ;(strip.querySelector('.mute') as HTMLElement).title = 'M = mute: hide this layer from the audience'
    ;(strip.querySelector('.solo') as HTMLElement).title = 'S = cue: show only this layer on your monitor (the audience is not affected)'
    ;(strip.querySelector('.blend') as HTMLElement).title = 'How this layer mixes with the layers under it'
    // the first click on a strip that is not selected only selects it: its fader must not move
    strip.addEventListener('pointerdown', (e) => {
      if (learnHook.active || (e.target as HTMLElement).closest('button, select')) return
      if (show.selected !== i) {
        show.selected = i; renderInspector(); highlightSel()
        if ((e.target as HTMLElement).closest('.slider')) { e.preventDefault(); e.stopPropagation() }
      }
    }, true)
    onRefresh(strip, () => { strip.classList.toggle('empty', !l().gen); strip.classList.toggle('muted', l().mute); strip.dataset.group = l().group })
    mixer.append(strip)
  })
  highlightSel()
}
function renderQuickFx() {
  const q = document.getElementById('quickfx')!
  q.innerHTML = ''
  const fx = () => show.scene.fx
  q.append(el('h4', { title: 'These effects act on the whole output, every layer. More in the Master FX tab (Edit mode).' }, 'Output FX · whole screen'),
    slider({ label: 'Trails', get: () => fx().feedback.v, set: (v) => (fx().feedback.v = v), id: 'fx.feedback', def: 0 }),
    slider({ label: 'Kaleido', get: () => fx().kaleido.v, set: (v) => (fx().kaleido.v = v), id: 'fx.kaleido', def: 0 }),
    slider({ label: 'RGB split', get: () => fx().rgb.v, set: (v) => (fx().rgb.v = v), id: 'fx.rgb', def: 0 }),
    slider({ label: 'Glitch', get: () => fx().glitch.v, set: (v) => (fx().glitch.v = v), id: 'fx.glitch', def: 0 }),
    slider({ label: 'Pixelate', get: () => fx().pixel.v, set: (v) => (fx().pixel.v = v), id: 'fx.pixel', def: 0 }),
    slider({ label: 'Hue shift', get: () => fx().hueShift.v, set: (v) => (fx().hueShift.v = v), id: 'fx.hue', def: 0 }),
    el('div', { class: 'row' },
      toggle('Fold ↔', () => (fx().mirror & 1) === 1, (v) => (fx().mirror = ((fx().mirror & 2) | (v ? 1 : 0)) as any), 'fx.mirrorh'),
      toggle('Fold ↕', () => (fx().mirror & 2) === 2, (v) => (fx().mirror = ((fx().mirror & 1) | (v ? 2 : 0)) as any), 'fx.mirrorv'),
      toggle('Invert', () => fx().invert, (v) => (fx().invert = v), 'fx.invert')))
}

// ---------------------------------------------------------------- Perform deck: the selected layer on knobs, no scrolling
function renderDeck() {
  const d = document.getElementById('deck')!
  d.innerHTML = ''
  const title = el('span', { class: 'deck-name' })
  onRefresh(title, () => { title.textContent = `Layer ${show.selected + 1} · ${genById(L().gen)?.name ?? 'empty'}` })
  const id = (k: string) => `sel.${k}`
  const K = (label: string, get: () => number, set: (v: number) => void, def: number, k: string, fmt?: (v: number) => string) =>
    knob({ label, get, set, def, fmt, id: id(k) })
  const pv = (f: () => { v: number }) => ({ get: () => f().v, set: (v: number) => (f().v = v) })
  const knobs = el('div', { class: 'deck-knobs' },
    K('Scale', pv(() => L().scale).get, pv(() => L().scale).set, 0.5, 'scale'),
    K('Rotate', pv(() => L().rot).get, pv(() => L().rot).set, 0.5, 'rot'),
    K('Hue', pv(() => L().hue).get, pv(() => L().hue).set, 0, 'hue'),
    K('Sat', () => L().sat, (v) => (L().sat = v), 0.85, 'sat'),
    K('Speed', () => L().speed, (v) => (L().speed = v), 0.5, 'speed', (v) => `${speedRate(v).toFixed(1)}×`),
    K('Bright', () => L().bright, (v) => (L().bright = v), 0.5, 'bright'),
    K('Contrast', () => L().contrast, (v) => (L().contrast = v), 0.5, 'contrast'),
    K('Blur', () => L().blur, (v) => (L().blur = v), 0, 'blur'),
    K('Luma key', () => L().key, (v) => (L().key = v), 0, 'key'),
    K('Pixelate', pv(() => L().lpix).get, pv(() => L().lpix).set, 0, 'pix'),
    K('RGB split', pv(() => L().lrgb).get, pv(() => L().lrgb).set, 0, 'rgb'),
    K('Tilt', pv(() => L().rx).get, pv(() => L().rx).set, 0.5, 'rx'))
  const anim = toggle('✨ Animate', () => L().auto.on, (v) => { L().auto.on = v; if (v && autoAmt(L().auto) < 0.001) Object.assign(L().auto, AUTO_PRESET) }, id('auto'), 'auto-go')
  const sw = (lab: string, k: 'img' | 'key' | 'lfx') => {
    const b = toggle(lab, () => !L().off[k], (v) => (L().off[k] = !v), id('on.' + k), 'deck-sw')
    b.title = `${lab} section on / off (settings are kept when off)`
    return b
  }
  d.append(el('div', { class: 'deck-head', title: 'The selected layer (click a strip to choose). Drag a knob up / down, double-click = reset.' }, title,
    el('div', { class: 'deck-sws' }, anim, sw('Image', 'img'), sw('Key', 'key'), sw('FX', 'lfx'),
      toggle('Beat strobe', () => L().strobe, (v) => (L().strobe = v), id('strobe'), 'deck-sw'))), knobs)
}

/** Strip state: what the audience sees right now. */
function markStrips(f: Frame) {
  const h = msEl.querySelector('.ms-head .hint')
  if (h) h.textContent = safeLoad && layerLive(show.selected) ? `click → an off-air layer (layer ${show.selected + 1} is on air)` : `click → layer ${show.selected + 1}`
  mixer.querySelectorAll('.strip').forEach((st, i) => {
    const l = show.scene.layers[i]
    const live = !!l.gen && f.layers[i].opacity > 0.01 && !show.blackout
    st.classList.toggle('live', live)
    st.classList.toggle('offair', !!l.gen && !live)
    const tag = st.querySelector('.air') as HTMLElement
    if (tag) {
      tag.textContent = dips[i] ? '◐ fading' : !l.gen ? '' : live ? '● live' : l.mute ? 'muted' : 'standby'
      tag.title = !l.gen ? '' : live ? 'The audience sees this layer' : l.mute ? 'Muted' : l.opacity < 0.01 ? 'Fader at 0' : `Side ${l.group} is faded out by the crossfader`
    }
  })
}

function highlightSel() {
  const h = msEl.querySelector('.ms-head .hint'); if (h) h.textContent = `click → layer ${show.selected + 1}`
  mixer.querySelectorAll('.strip').forEach((s, i) => s.classList.toggle('sel', i === show.selected))
  document.querySelectorAll('#thumb-labels span').forEach((s, i) => s.classList.toggle('sel', i === show.selected))
  markPlaying()
  refreshAll()
}
/** Media set: outline the slot the selected layer is playing (Modul8 shows it in red). */
function markPlaying() {
  const l = L()
  const cur = l.gen === 'media' ? l.mediaId : ''
  msEl.querySelectorAll<HTMLElement>('.ms-slot').forEach((s) => s.classList.toggle('playing', !!cur && s.dataset.id === cur))
}

// thumbnail labels (click to select layer)
const nextLabel = el('span', { class: 'next', title: 'NEXT: preview of the side the audience does NOT see now. Move the crossfader (or press A / B) to bring it on screen.' }, 'NEXT')
const thumbLabels = document.getElementById('thumb-labels')!
{
  // (NEXT now has its own pane)
}
for (let i = 0; i < LAYER_COUNT; i++) {
  const s = el('span', {}, String(i + 1))
  s.addEventListener('click', () => { show.selected = i; renderInspector(); highlightSel() })
  thumbLabels.append(s)
}

// ---------------------------------------------------------------- inspector
const inspector = document.getElementById('insp-body')!
let tab: 'layer' | 'fx' | 'mod' = 'layer'
const tabs = document.getElementById('tabs')!
tabs.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
  tab = b.dataset.tab as any
  tabs.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b))
  renderInspector()
}))

let liveRows: { row: ReturnType<typeof paramRow>; idx: number }[] = []

function renderInspector() {
  inspector.innerHTML = ''
  liveRows = []
  if (tab === 'layer') renderLayerTab()
  if (tab === 'fx') renderFxTab()
  if (tab === 'mod') renderModTab()
  showMidiMapped()
}

// collapsible inspector sections, remembered across layers and reloads
// first visit: every panel is open, side by side in columns (Modul8 shows all its panels at once)
const collapsed = new Set<string>(JSON.parse(localStorage.getItem('vj3d.collapsed.v3') ?? '[]'))
function section(title: string, ...children: (Node | null)[]) {
  const key = title.replace(/^Layer \d+ — /, '').replace(/^.+ — parameters$/, 'parameters')
  const h = el('h4', { class: 'fold', title: 'Click to fold / unfold' }, el('span', { class: 'fold-t' }, title))
  const sec = el('section', { class: `sec ${collapsed.has(key) ? 'folded' : ''}` }, h, el('div', { class: 'sec-body' }, ...children))
  h.addEventListener('click', () => {
    if (collapsed.has(key)) collapsed.delete(key); else collapsed.add(key)
    sec.classList.toggle('folded', collapsed.has(key))
    localStorage.setItem('vj3d.collapsed.v3', JSON.stringify([...collapsed]))
  })
  return sec
}
/** A section with an ON/OFF switch in its title (Modul8-style arming): set it up off air, switch it on at the right moment.
 *  Off keeps every value, it only bypasses them. */
function armedSection(title: string, get: () => boolean, set: (v: boolean) => void, id: string | undefined, ...children: (Node | null)[]) {
  const sec = section(title, ...children)
  const sw = toggle('ON', get, set, id, 'sec-sw')
  sw.title = `${title}: on / off. Off keeps your settings but bypasses them, so you can prepare the look and switch it on live.`
  sw.addEventListener('click', (e) => e.stopPropagation())
  onRefresh(sw, () => { sw.textContent = get() ? 'ON' : 'OFF'; sec.classList.toggle('bypassed', !get()) })
  sec.querySelector('h4')!.append(sw)
  return sec
}

let libOpen = false
/** Back to the generator's own settings: keeps the content, side, opacity and blend. */
function resetLook(l: LayerState) {
  const f = makeLayer(l.gen, l.group)
  if (l.gen === 'isf') parseIsf(l.isf).mapped.forEach((inp, k) => { f.p[k].v = isfNorm(inp) })
  Object.assign(l, {
    p: f.p, speed: f.speed, sat: f.sat, scale: f.scale, rot: f.rot, x: f.x, y: f.y, mirror: f.mirror, invert: f.invert,
    lpix: f.lpix, lrgb: f.lrgb, key: f.key, strobe: f.strobe, hue: { v: l.hue.v, mod: { src: 'none', amt: 0 } }
  })
}

function renderLayerTab() {
  const i = show.selected
  const id = (k: string) => `L${i + 1}.${k}`
  const l = L()
  // generator library
  const lib = el('div', { class: 'lib' })
  for (const cat of ['shader', '3d', 'media'] as const) {
    const row = el('div', { class: 'lib-row' }, el('span', { class: 'cat' }, cat === 'shader' ? '2D' : cat === '3d' ? '3D' : 'Media'))
    for (const g of GENERATORS.filter((x) => x.cat === cat)) {
      const thumb = g.id === 'media' ? el('span', { class: 'gen-ico' }, '🎞') : g.id === 'webcam' ? el('span', { class: 'gen-ico' }, '📷')
        : el('img', { src: `gen-thumbs/${g.id}.jpg`, alt: '', loading: 'lazy' })
      const b = el('button', { class: `gen card ${l.gen === g.id ? 'on' : ''}`, title: g.name }, thumb, el('span', { class: 'gen-name' }, g.name))
      b.addEventListener('click', () => {
        libOpen = false
        const wasEmpty = !L().gen
        if (!wasEmpty && L().swap && g.id !== L().gen) {
          const li = L()
          swapLayer(show.selected, () => {
            setGenerator(li, g.id)
            if (g.id === 'isf') parseIsf(li.isf).mapped.forEach((inp, k) => { li.p[k].v = isfNorm(inp) })
            renderInspector()
          })
          renderInspector(); return
        }
        setGenerator(L(), g.id)
        if (g.id === 'isf') parseIsf(L().isf).mapped.forEach((inp, k) => { L().p[k].v = isfNorm(inp) })
        // a new layer over visible ones should not hide them
        const below = show.scene.layers.slice(0, show.selected).some((x) => x.gen && !x.mute && x.opacity > 0)
        const footage = g.id === 'media' || g.id === 'webcam'
        if (wasEmpty && below) {
          if (g.id === 'text') { L().key = 0.1 } else if (!footage && L().blend === 'normal') L().blend = 'screen'
        }
        if (wasEmpty) {
          const sideLive = (L().group === 'A' ? show.crossfade : 1 - show.crossfade) < 0.5
          if (sideLive && !show.blackout) {
            L().opacity = 0
            toast(`Layer ${show.selected + 1} is ready but hidden (fader at 0): raise its fader to show it to the audience.`)
          } else toast(`Layer ${show.selected + 1} is ready on side ${L().group}, not on screen yet: move the crossfader to ${L().group} to show it. Press S to cue it on the monitor.`)
        }
        renderInspector(); refreshAll()
      })
      row.append(b)
    }
    lib.append(row)
  }
  const tools = el('div', { class: 'tool-row' }, button('🎲 Random layer', () => {
    randomizeLayer(L()); if (L().opacity === 0) L().opacity = 1
    renderInspector(); refreshAll()
  }, `L${i + 1}.random`, 'small'), button('Reset to default', () => {
    resetLook(L()); renderInspector(); refreshAll(); toast('Layer back to its default settings (Ctrl/Cmd + Z to undo)')
  }, undefined, 'small'), button('Clear modulation', () => {
    const x = L()
    for (const p of [...x.p, x.hue, x.scale, x.rot, x.lpix, x.lrgb]) p.mod = { src: 'none', amt: 0 }
    renderInspector(); refreshAll(); toast('All modulation removed from this layer (Ctrl/Cmd + Z to undo)')
  }, undefined, 'small'), button('Clear layer', () => {
    const grp = L().group
    show.scene.layers[i] = makeLayer('', grp)
    renderInspector(); refreshAll()
  }, undefined, 'small'))
  tools.querySelectorAll('button')[1].setAttribute('title', 'Undo a mess: parameters, speed, size, position and layer FX back to default. Keeps the visual, blend and opacity.')
  const cur = genById(l.gen)
  const showLib = !l.gen || libOpen
  const head = el('div', { class: 'lib-cur' },
    el('span', { class: 'cur-name' }, cur ? cur.name : 'Empty: pick a visual'),
    cur ? button(showLib ? 'Hide list ▴' : 'Change visual ▾', () => { libOpen = !libOpen; renderInspector() }, undefined, 'small') : null)
  const mixRow = el('div', { class: 'row mix-row' },
    el('span', { class: 'lbl' }, 'Blend'),
    select(BLEND_MODES.map((b) => ({ v: b, l: BLEND_LABEL[b] })), () => L().blend, (v) => (L().blend = v)),
    el('span', { class: 'lbl' }, 'Side'),
    toggle('A', () => L().group === 'A', () => (L().group = 'A'), undefined, 'side-a'),
    toggle('B', () => L().group === 'B', () => (L().group = 'B'), undefined, 'side-b'),
    el('span', { class: 'lbl', title: 'How this layer changes when you load another visual or media' }, 'Change'),
    select([{ v: 0, l: 'cut' }, { v: 1, l: 'fade 1 beat' }, { v: 4, l: 'fade 1 bar' }, { v: 8, l: 'fade 2 bars' }], () => L().swap, (v) => (L().swap = v), 'quiet'))
  const onAir = el('span', { class: 'onair' })
  onRefresh(onAir, () => {
    const lf = lastFrame?.layers[i]
    const live = !!lf && lf.opacity > 0.01 && !show.blackout
    onAir.textContent = live ? '● ON AIR — changes are seen by the audience' : '○ off air'
    onAir.classList.toggle('live', live)
  })
  inspector.append(section(`Layer ${i + 1} — visual`, onAir, head, showLib ? lib : null, l.gen ? mixRow : null, tools))

  const g = genById(l.gen)
  if (!g) return

  if (g.id === 'isf') {
    const info = parseIsf(l.isf)
    const ta = el('textarea', { class: 'code-in', spellcheck: 'false', placeholder: 'Paste an ISF .fs shader here, or drop the file' }) as HTMLTextAreaElement
    ta.value = l.isf
    const errBox = el('pre', { class: 'code-err' })
    const applyIsf = (src: string) => {
      const inf = parseIsf(src)
      L().isf = src
      // put the faders on the shader's own defaults
      inf.mapped.forEach((inp, k) => { L().p[k].v = isfNorm(inp) })
      renderInspector()
    }
    let t = 0
    ta.addEventListener('input', () => { clearTimeout(t); t = window.setTimeout(() => { L().isf = ta.value }, 700) })
    ta.addEventListener('keydown', (e) => e.stopPropagation())
    ta.addEventListener('dragover', (e) => e.preventDefault())
    ta.addEventListener('drop', async (e) => {
      e.preventDefault()
      const f = e.dataTransfer?.files?.[0]
      if (f) applyIsf(await f.text())
    })
    const file = el('input', { type: 'file', accept: '.fs,.frag,.glsl,.txt', style: { display: 'none' } }) as HTMLInputElement
    file.addEventListener('change', async () => { const f = file.files?.[0]; if (f) applyIsf(await f.text()) })
    onRefresh(errBox, () => {
      const err = info.error || engine.isfErrors[show.selected]
      errBox.textContent = err ? err.trim() : `loaded ✓ ${info.mapped.length} input(s) on the faders${info.imageInput ? ` · “${info.imageInput}” = layer below` : ''}`
      errBox.classList.toggle('bad', !!err)
    })
    inspector.append(section('ISF shader',
      el('p', { class: 'hint' }, info.description || info.name || 'Interactive Shader Format: the open shader format used by VDMX and other VJ tools. Check each shader’s licence before using it in a show.'),
      info.credit ? el('p', { class: 'hint' }, `Credit: ${info.credit}`) : null,
      el('div', { class: 'row' },
        button('Open .fs file…', () => file.click(), undefined, 'small'), file,
        button('Example', () => applyIsf(ISF_EXAMPLE), undefined, 'small'),
        el('a', { href: 'https://editor.isf.video/', target: '_blank', rel: 'noopener', class: 'link' }, 'Browse ISF shaders ↗')),
      ta, errBox))
  }
  if (g.id === 'code') {
    const ta = el('textarea', { class: 'code-in', spellcheck: 'false' }) as HTMLTextAreaElement
    ta.value = l.code
    const errBox = el('pre', { class: 'code-err' })
    let t = 0
    ta.addEventListener('input', () => {
      clearTimeout(t)
      t = window.setTimeout(() => { L().code = ta.value }, 400)
    })
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.key === 'Tab') { e.preventDefault(); ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end') }
    })
    onRefresh(errBox, () => {
      const err = engine.codeErrors[show.selected]
      errBox.textContent = err ? err.trim() : 'compiled ✓'
      errBox.classList.toggle('bad', !!err)
    })
    inspector.append(section('Live GLSL (compiles as you type; errors keep the last good version)', ta, errBox,
      button('Reset example', () => { L().code = DEFAULT_CODE; renderInspector() }, undefined, 'small')))
  }
  if (g.id === 'text') {
    const inp = el('input', { type: 'text', class: 'text-in', value: l.text, placeholder: 'Text…' }) as HTMLInputElement
    inp.addEventListener('input', () => (L().text = inp.value))
    inspector.append(section('Text', inp))
  }
  if (g.id === 'media') {
    const cur = l.mediaId ? mediaNames.get(l.mediaId) : ''
    const drop = el('div', { class: 'drop' }, cur ? `Playing: ${cur}` : 'No file in this layer yet.', el('br'),
      el('span', { class: 'hint' }, 'Click a slot in the Media set (bottom left) to change it, or drop a file here.'))
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over') })
    drop.addEventListener('dragleave', () => drop.classList.remove('over'))
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); addFiles([...(e.dataTransfer?.files ?? [])]) })
    inspector.append(section('Media', drop))
    if (l.mediaId && engine.videoDuration(l.mediaId) > 0) inspector.append(playbackSection(i, id))
  }

  const params = el('div', { class: 'params' })
  let names: string[] = g.params
  if (g.id === 'isf') {
    const info = parseIsf(L().isf)
    names = info.mapped.map((x) => x.LABEL || x.NAME)
  }
  names.forEach((name, k) => {
    const isfIn = g.id === 'isf' ? parseIsf(L().isf).mapped[k] : null
    const row = paramRow(name, () => L().p[k], id(`p${k + 1}`), g.defaults[k], isfIn ? (v) => { const x = isfValue(isfIn, v); return typeof x === 'boolean' ? (x ? 'on' : 'off') : Number.isInteger(x) ? String(x) : x.toFixed(2) } : undefined)
    liveRows.push({ row, idx: k })
    params.append(row)
  })
  inspector.append(section(`${g.name} — parameters`, params))
  inspector.append(autoSection(id))

  inspector.append(section(g.id === 'media' ? 'Size & colour' : 'Speed, size & colour',
    g.id === 'media' ? null : slider({ label: 'Speed (this layer)', get: () => L().speed, set: (v) => (L().speed = v), id: id('speed'), def: 0.5, fmt: (v) => `${speedRate(v).toFixed(2)}×` }),
    el('div', { class: 'row two' }, paramRow('Scale', () => L().scale, id('scale'), 0.5), paramRow('Rotate', () => L().rot, id('rot'), 0.5)),
    el('div', { class: 'row two' }, paramRow('Hue', () => L().hue, id('hue')),
      slider({ label: 'Saturation', get: () => L().sat, set: (v) => (L().sat = v), id: id('sat'), def: 0.85 }))))

  // position pad (Modul8 GRID): drag to place, double-click to centre
  const dot = el('div', { class: 'xy-dot' })
  const pad = el('div', { class: 'xy-pad', title: 'Drag to place the layer · double-click = centre' }, el('span', { class: 'xy-hint' }, 'drag · dbl-click = centre'), el('div', { class: 'xy-cross' }), dot)
  onRefresh(pad, () => { dot.style.left = `${L().x * 100}%`; dot.style.top = `${(1 - L().y) * 100}%` })
  const padSet = (e: PointerEvent) => {
    const r = pad.getBoundingClientRect()
    L().x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); L().y = Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / r.height)); refreshAll()
  }
  pad.addEventListener('pointerdown', (e) => {
    if (learnHook.active) return
    pad.setPointerCapture(e.pointerId); padSet(e)
    const mv = (ev: PointerEvent) => padSet(ev)
    const up = () => { pad.removeEventListener('pointermove', mv); pad.removeEventListener('pointerup', up); uiHooks.commit() }
    pad.addEventListener('pointermove', mv); pad.addEventListener('pointerup', up)
  })
  pad.addEventListener('dblclick', () => { L().x = 0.5; L().y = 0.5; refreshAll(); uiHooks.commit() })
  inspector.append(section('Position, 3D & mirror',
    el('div', { class: 'pos-row' }, pad, el('div', { class: 'pos-sliders' },
      slider({ label: 'Position X (← →)', get: () => L().x, set: (v) => (L().x = v), id: id('x'), def: 0.5 }),
      slider({ label: 'Position Y (↓ ↑)', get: () => L().y, set: (v) => (L().y = v), id: id('y'), def: 0.5 }),
      slider({ label: 'Perspective', get: () => L().fov, set: (v) => (L().fov = v), id: id('fov'), def: 0.5 }))),
    el('div', { class: 'row two' }, paramRow('Tilt ↕ (X axis)', () => L().rx, id('rx'), 0.5), paramRow('Tilt ↔ (Y axis)', () => L().ry, id('ry'), 0.5)),
    button('Reset position & 3D', () => { const l = L(); l.x = 0.5; l.y = 0.5; l.rx = { v: 0.5, mod: { src: 'none', amt: 0 } }; l.ry = { v: 0.5, mod: { src: 'none', amt: 0 } }; l.fov = 0.5; refreshAll(); uiHooks.commit() }, undefined, 'small quiet'),
    el('div', { class: 'row' },
      el('span', { class: 'lbl' }, 'Mirror'),
      select([{ v: 0, l: 'none' }, { v: 4, l: 'flip ↔' }, { v: 5, l: 'flip ↕' }, { v: 6, l: 'flip both' }, { v: 1, l: 'fold ↔ (symmetric)' }, { v: 2, l: 'fold ↕ (symmetric)' }, { v: 3, l: 'fold both' }], () => L().mirror, (v) => (L().mirror = v)),
      toggle('Invert', () => L().invert, (v) => (L().invert = v), id('invert')))))

  const tintS = (n: number, lab: string) => slider({ label: lab, get: () => L().tint[n], set: (v) => (L().tint[n] = v), id: id('tint' + 'rgb'[n]), def: 1, cls: 'tint-' + 'rgb'[n] })
  const imgSec = armedSection('Image', () => !L().off.img, (v) => (L().off.img = !v), id('on.img'),
    el('div', { class: 'row two' },
      slider({ label: 'Brightness', get: () => L().bright, set: (v) => (L().bright = v), id: id('bright'), def: 0.5 }),
      slider({ label: 'Contrast', get: () => L().contrast, set: (v) => (L().contrast = v), id: id('contrast'), def: 0.5 })),
    el('div', { class: 'row three', title: 'Colorize: lower a channel to tint the layer' }, tintS(0, 'Red'), tintS(1, 'Green'), tintS(2, 'Blue')),
    slider({ label: 'Blur', get: () => L().blur, set: (v) => (L().blur = v), id: id('blur'), def: 0 }))
  inspector.append(imgSec)

  const hex = () => '#' + L().ckey.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')
  const setHex = (h: string) => { const n = parseInt(h.slice(1), 16); L().ckey = [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; if (L().ctol < 0.02) L().ctol = 0.3; refreshAll(); uiHooks.commit() }
  const keyCol = el('input', { type: 'color', class: 'keycol', title: 'Colour to remove' }) as HTMLInputElement
  keyCol.addEventListener('input', () => setHex(keyCol.value))
  onRefresh(keyCol, () => { keyCol.value = hex() })
  const swatch = (h: string, lab: string) => { const b = button(lab, () => setHex(h), undefined, 'small'); b.title = `Key out ${lab.toLowerCase()}`; onRefresh(b, () => b.classList.toggle('on', L().ctol > 0.001 && hex() === h)); return b }
  const dropper = 'EyeDropper' in window ? button('⌖ Pick', async () => {
    try { const r = await new (window as any).EyeDropper().open(); setHex(r.sRGBHex) } catch { /* cancelled */ }
  }, undefined, 'small') : null
  if (dropper) dropper.title = 'Pick the colour to remove anywhere on screen (e.g. on the layer preview)'
  inspector.append(armedSection('Keying', () => !L().off.key, (v) => (L().off.key = !v), id('on.key'),
    slider({ label: 'Luma key (black = transparent)', get: () => L().key, set: (v) => (L().key = v), id: id('key'), def: 0 }),
    el('div', { class: 'row keyrow' }, el('span', { class: 'lbl' }, 'Chroma key'), keyCol, swatch('#00ff00', 'Green'), swatch('#0000ff', 'Blue'), dropper),
    slider({ label: 'Chroma tolerance (0 = off)', get: () => L().ctol, set: (v) => (L().ctol = v), id: id('ctol'), def: 0 })))

  inspector.append(armedSection('Layer FX', () => !L().off.lfx, (v) => (L().off.lfx = !v), id('on.lfx'),
    el('div', { class: 'row two' }, paramRow('Pixelate', () => L().lpix, id('pix'), 0), paramRow('RGB split', () => L().lrgb, id('rgb'), 0)),
    el('div', { class: 'row' }, toggle('Beat strobe', () => L().strobe, (v) => (L().strobe = v), id('strobe')))))
}

// ---------------------------------------------------------------- auto animation (inspector)
function autoSection(id: (k: string) => string) {
  // one-click animation (Modul8 ANIMATION FX)
  const A = () => L().auto
  const autoBtn = toggle('✨ Animate', () => A().on, (v) => { A().on = v; if (v && autoAmt(A()) < 0.001) Object.assign(A(), AUTO_PRESET) }, id('auto.go'), 'small auto-go')
  autoBtn.title = 'One click: the layer moves, breathes, tilts and shifts colour on the tempo. Click again to stop (your amounts are kept).'
  onRefresh(autoBtn, () => { autoBtn.textContent = A().on ? '✨ Animating' : '✨ Animate' })
  const stopBtn = button('Reset', () => { Object.assign(L().auto, { move: 0, scale: 0, rot: 0, spin: 0, color: 0, on: false }); refreshAll(); uiHooks.commit() }, id('auto.stop'), 'small')
  stopBtn.title = 'Stop and set every amount back to 0'
  const aS = (k: 'move' | 'scale' | 'rot' | 'spin' | 'color', lab: string) => slider({ label: lab, get: () => A()[k], set: (v) => { A()[k] = v; if (v > 0.001 && !A().on) { A().on = true; refreshAll() } }, id: id('auto.' + k), def: 0 })
  return armedSection('Auto animation', () => A().on, (v) => { A().on = v; if (v && autoAmt(A()) < 0.001) Object.assign(A(), AUTO_PRESET) }, undefined,
    el('div', { class: 'row' }, autoBtn, stopBtn,
      select([1, 2, 4, 8, 16, 32].map((b) => ({ v: b, l: `cycle ${b} beat${b > 1 ? 's' : ''}` })), () => A().beats, (v) => (A().beats = v)),
      select([{ v: 'smooth', l: 'smooth' }, { v: 'linear', l: 'linear' }, { v: 'random', l: 'random' }, { v: 'sound', l: 'sound (bass)' }] as { v: AutoAnim['style']; l: string }[], () => A().style, (v) => (A().style = v))),
    el('div', { class: 'row two' }, aS('move', 'Move'), aS('scale', 'Scale')),
    el('div', { class: 'row two' }, aS('rot', 'Rotate (turns per cycle)'), aS('spin', '3D wobble')),
    aS('color', 'Colour cycle'))

}

// ---------------------------------------------------------------- video playback (inspector)
let scrub: { i: number; bar: HTMLElement; head: HTMLElement; ina: HTMLElement; time: HTMLElement } | null = null
const fmtT = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`
function playbackSection(i: number, id: (k: string) => string) {
  const V = () => L().vid
  const head = el('div', { class: 'vs-head' })
  const ina = el('div', { class: 'vs-in' })
  const time = el('span', { class: 'vs-time' })
  const bar = el('div', { class: 'vs-bar', title: 'Hold and drag = scratch (the video follows your hand) · Alt+click = set IN · Shift+click = set OUT' }, ina, head)
  const at = (e: PointerEvent) => Math.max(0, Math.min(1, (e.clientX - bar.getBoundingClientRect().left) / bar.clientWidth))
  const seek = (e: PointerEvent) => {
    const dur = engine.videoDuration(L().mediaId); if (!dur) return
    const f = at(e)
    if (e.altKey) { V().a = Math.min(f, V().b - 0.01); refreshAll(); return }
    if (e.shiftKey) { V().b = Math.max(f, V().a + 0.01); refreshAll(); return }
    const [a, b] = vspan(L(), dur)
    vpos[i] = Math.max(a, Math.min(b, f * dur)); vmid[i] = L().mediaId
  }
  bar.addEventListener('pointerdown', (e) => {
    bar.setPointerCapture(e.pointerId); seek(e)
    if (!e.altKey && !e.shiftKey) { vhold[i] = true; bar.classList.add('scratching') }
    const mv = (ev: PointerEvent) => { if (!ev.altKey && !ev.shiftKey) seek(ev) }
    const up = () => { vhold[i] = false; bar.classList.remove('scratching'); bar.removeEventListener('pointermove', mv); bar.removeEventListener('pointerup', up); bar.removeEventListener('pointercancel', up); uiHooks.commit() }
    bar.addEventListener('pointercancel', up)
    bar.addEventListener('pointermove', mv); bar.addEventListener('pointerup', up)
  })
  scrub = { i, bar, head, ina, time }
  const modes = el('div', { class: 'seg' },
    ...(['loop', 'ping', 'once'] as const).map((m) => {
      const b = button(m === 'loop' ? '⟳ Loop' : m === 'ping' ? '⇄ Ping-pong' : '→| Once', () => { V().mode = m; if (m === 'once') restartVideo(i); refreshAll(); uiHooks.commit() }, id('vmode.' + m), 'small')
      b.title = m === 'loop' ? 'Jump back to IN at the end' : m === 'ping' ? 'Bounce between IN and OUT' : 'Play IN→OUT once, then hold the last frame'
      onRefresh(b, () => b.classList.toggle('on', V().mode === m))
      return b
    }))
  const rev = toggle('▶ Forward', () => V().rev, (v) => (V().rev = v), id('vrev'))
  rev.title = 'Direction: click to play backwards / forwards'
  onRefresh(rev, () => { rev.textContent = V().rev ? '◀ Reverse' : '▶ Forward' })
  const pause = toggle('❚❚ Pause', () => !!V().pause, (v) => (V().pause = v), id('vpause'))
  pause.title = 'Hold the current frame (drag on the timeline to scratch)'
  onRefresh(pause, () => { pause.textContent = V().pause ? '▶ Play' : '❚❚ Pause' })
  const restart = button('⏮ Restart', () => restartVideo(i), id('vrestart'), 'small')
  restart.dataset.key = 'Home'
  restart.title = 'Back to the IN point (or OUT when reversed)'
  const sync = select([
    { v: 0, l: 'Free speed', t: 'Use the speed fader' },
    { v: 1, l: '= 1 bar', t: 'IN→OUT lasts one bar of the BPM' },
    { v: 2, l: '= 2 bars' }, { v: 4, l: '= 4 bars' }, { v: 8, l: '= 8 bars' }
  ], () => V().bars, (v) => (V().bars = v))
  sync.title = 'Lock the IN→OUT length to the tempo (in ping-pong, one pass = the chosen bars)'
  const realRate = () => { const dur = engine.videoDuration(L().mediaId); const [a, b] = vspan(L(), dur || 1); return vrate(L(), b - a) }
  const speed = slider({ label: 'Video speed', get: () => V().rate, set: (v) => { V().rate = v; if (V().bars) { V().bars = 0; refreshAll() } }, id: id('vrate'), def: 0.5,
    fmt: (v) => V().bars ? `${realRate().toFixed(2)}× · ${V().bars} bar${V().bars > 1 ? 's' : ''} = ${((V().bars * 240) / clock.bpm).toFixed(1)} s` : `${speedRate(v).toFixed(2)}×` })
  onRefresh(speed, () => speed.classList.toggle('dim', V().bars > 0))
  // exact presets (the fader is curved, like the other speed faders)
  const preset = (lab: string, x: number) => { const b = button(lab, () => { V().rate = Math.sqrt(x / 4); V().bars = 0; refreshAll(); uiHooks.commit() }, undefined, 'small'); b.title = `Play at ${lab}`; onRefresh(b, () => b.classList.toggle('on', !V().bars && Math.abs(speedRate(V().rate) - x) < 0.005)); return b }
  const presets = el('div', { class: 'seg presets' }, preset('¼×', 0.25), preset('½×', 0.5), preset('1×', 1), preset('2×', 2), preset('4×', 4))
  const range = el('div', { class: 'row two' },
    slider({ label: 'IN', get: () => V().a, set: (v) => (V().a = Math.min(v, V().b - 0.01)), id: id('vin'), def: 0, fmt: (v) => fmtT(v * engine.videoDuration(L().mediaId)) }),
    slider({ label: 'OUT', get: () => V().b, set: (v) => (V().b = Math.max(v, V().a + 0.01)), id: id('vout'), def: 1, fmt: (v) => fmtT(v * engine.videoDuration(L().mediaId)) }))
  return section('Playback', el('div', { class: 'vs' }, bar, time), modes,
    el('div', { class: 'row' }, pause, rev, restart, sync), speed, presets, range)
}
function updateScrub() {
  if (!scrub || !scrub.bar.isConnected || scrub.i !== show.selected) return
  const l = show.scene.layers[scrub.i]
  const dur = engine.videoDuration(l.mediaId); if (!dur) return
  const a = Math.min(l.vid.a, l.vid.b), b = Math.max(l.vid.a, l.vid.b)
  scrub.ina.style.left = `${a * 100}%`; scrub.ina.style.width = `${(b - a) * 100}%`
  scrub.head.style.left = `${(vpos[scrub.i] / dur) * 100}%`
  scrub.time.textContent = `${fmtT(vpos[scrub.i])} / ${fmtT(dur)}`
}

function mediaPool() {
  const box = el('div', { class: 'pool' })
  const input = el('input', { type: 'file', accept: 'video/*,image/*,.mov,.gif', multiple: true, style: { display: 'none' } }) as HTMLInputElement
  input.addEventListener('change', () => { addFiles([...(input.files ?? [])]) })
  const drop = el('div', { class: 'drop' }, 'Drop videos / images here or ', button('browse…', () => input.click(), undefined, 'small'), input)
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over') })
  drop.addEventListener('dragleave', () => drop.classList.remove('over'))
  drop.addEventListener('drop', (e) => {
    e.preventDefault(); drop.classList.remove('over')
    addFiles([...(e.dataTransfer?.files ?? [])])
  })
  box.append(drop)
  const list = el('div', { class: 'pool-list' })
  for (const [id, name] of mediaNames) {
    const item = el('div', { class: `pool-item ${L().mediaId === id ? 'on' : ''}` },
      el('span', {}, name),
      button('✕', async (ev?: any) => {
        const del = item.querySelector('button') as HTMLButtonElement
        const users = show.scene.layers.map((x, k) => (x.mediaId === id ? k + 1 : 0)).filter(Boolean)
        if (!del.classList.contains('armed')) {
          del.classList.add('armed'); del.textContent = users.length ? `Delete? used on layer ${users.join(', ')}` : 'Delete?'
          setTimeout(() => { if (del.isConnected) { del.classList.remove('armed'); del.textContent = '✕' } }, 3000)
          return
        }
        show.scene.layers.forEach((x) => { if (x.mediaId === id) x.mediaId = '' })
        mediaNames.delete(id); mediaBlobs.delete(id); engine.removeMedia(id)
        link.send({ type: 'media-remove', id })
        await deleteMedia(id)
        renderInspector()
      }, undefined, 'small'))
    item.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).tagName === 'BUTTON') return
      L().mediaId = id; renderInspector()
    })
    list.append(item)
  }
  if (!mediaNames.size) list.append(el('div', { class: 'hint' }, 'No media yet. Files stay in this browser only.'))
  box.append(list)
  return box
}

async function addFiles(files: File[], slot?: number, toLayer = true) {
  const target = show.selected
  const content = () => L().gen + L().mediaId
  const before = content()
  let last = ''
  const later: { f: File; slot?: number }[] = []
  for (const [k, raw] of files.entries()) {
    const at = slot === undefined ? undefined : slot + k
    const f = asMedia(raw)
    if (!f) { toast(`Skipped ${raw.name}: not a video or image`); continue }
    if (await needsConversion(f)) later.push({ f, slot: at })
    else last = await addMedia(f.name, f, at)
  }
  if (last && toLayer) loadMedia(last)
  else renderInspector()
  renderMediaSet()
  if (!later.length) return

  const converted = await convertAll(later)
  // a conversion can take minutes: only fill the layer if nothing moved there meanwhile
  if (converted && toLayer && !last && show.selected === target && content() === before) loadMedia(converted)
  renderMediaSet()
}

async function addMedia(name: string, blob: Blob, slot?: number) {
  const id = `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  registerMedia(id, name, blob)
  placeInMediaSet(id, slot)
  try { await putMedia({ id, name, blob }) } catch { toast('Could not store media for next session (storage full?)') }
  return id
}

// Conversions run one at a time, in a worker; the show keeps running.
let converting: { text: string; cancel: () => void } | null = null
let waiting = 0
let convQueue: Promise<unknown> = Promise.resolve()
function convertAll(jobs: { f: File; slot?: number }[]): Promise<string> {
  waiting += jobs.length
  toast(jobs.length > 1 ? `Converting ${jobs.length} files. They appear in the Media set when ready.` : `Converting “${jobs[0].f.name}”. It appears in the Media set when ready.`)
  const run = convQueue.then(async () => {
    let last = ''
    for (const { f, slot } of jobs) {
      const ctl = new AbortController()
      const progress = (p: number) => {
        converting = { text: `${Math.round(p * 100)}% ${f.name}${waiting > 1 ? ` (+${waiting - 1})` : ''}`, cancel: () => ctl.abort() }
        showConverting()
      }
      progress(0)
      try {
        last = await addMedia(f.name, await convert(f, progress, ctl.signal), slot)
        toast(`“${f.name}” is ready in the Media set`)
      } catch (e: any) {
        toast(ctl.signal.aborted ? `Cancelled “${f.name}”` : `Could not convert “${f.name}”: ${e?.message ?? e}`)
      }
      waiting--
      converting = null
      renderMediaSet()
    }
    return last
  })
  convQueue = run
  return run
}
function showConverting() {
  const box = msEl.querySelector('.ms-conv') as HTMLElement | null
  if (!box) return
  box.hidden = !converting
  box.querySelector('span')!.textContent = converting?.text ?? ''
  box.title = converting ? `Converting ${converting.text}` : ''
}

function registerMedia(id: string, name: string, blob: Blob) {
  mediaNames.set(id, name)
  mediaBlobs.set(id, blob)
  engine.addMedia(id, blob)
  link.send({ type: 'media-add', id, blob })
  makeThumb(id, blob)
}

// ---------------------------------------------------------------- media set (global bank, 8 pages × 16 slots)
const MS_PAGE = 16, MS_PAGES = 8
let mediaSet: (string | null)[] = (() => {
  try { const a = JSON.parse(localStorage.getItem('vj3d.mediaset') ?? '[]'); if (Array.isArray(a)) return a } catch { /* ignore */ }
  return []
})()
while (mediaSet.length < MS_PAGE * MS_PAGES) mediaSet.push(null)
let msPage = 0
const mediaThumbs = new Map<string, string>()
const saveMediaSet = () => localStorage.setItem('vj3d.mediaset', JSON.stringify(mediaSet))
function placeInMediaSet(id: string, slot?: number) {
  if (mediaSet.includes(id)) return
  let i = slot !== undefined && slot < mediaSet.length && !mediaSet[slot] ? slot : -1
  if (i < 0) { i = mediaSet.findIndex((x, k) => !x && k >= msPage * MS_PAGE); if (i < 0) i = mediaSet.findIndex((x) => !x) }
  if (i < 0) { toast('Media set is full (128 slots)'); return }
  mediaSet[i] = id
  saveMediaSet()
}
function makeThumb(id: string, blob: Blob) {
  const url = URL.createObjectURL(blob)
  if (!blob.type.startsWith('video')) { mediaThumbs.set(id, url); renderMediaSet(); return }
  const v = document.createElement('video')
  v.muted = true; v.src = url; v.preload = 'auto'
  v.addEventListener('loadeddata', () => { v.currentTime = Math.min(1, (v.duration || 2) / 3) }, { once: true })
  v.addEventListener('seeked', () => {
    const c = document.createElement('canvas'); c.width = 160; c.height = 90
    c.getContext('2d')!.drawImage(v, 0, 0, 160, 90)
    mediaThumbs.set(id, c.toDataURL('image/jpeg', 0.7))
    URL.revokeObjectURL(url)
    renderMediaSet()
  }, { once: true })
}
/** Put a media from the set into the selected layer (Modul8 style: pick a slot, it lands in the layer). */
// Safe load (default): media never lands on a layer the audience sees. If the selected layer is on air,
// the file goes to a layer on the off-air side (an empty one first) and shows in PREVIEW.
let safeLoad = localStorage.getItem('vj3d.safeload') !== '0'
const layerLive = (i: number) => (lastFrame?.layers[i]?.opacity ?? 0) > 0.01 && !show.blackout
function safeTarget(): number {
  if (!safeLoad || !layerLive(show.selected)) return show.selected
  const side = offAir()
  const ls = show.scene.layers
  const order = [...ls.keys()].filter((i) => !layerLive(i))
  const pick = order.find((i) => ls[i].group === side && ls[i].gen === 'media')
    ?? order.find((i) => ls[i].group === side && !ls[i].gen)
    ?? order.find((i) => !ls[i].gen)
    ?? order.find((i) => ls[i].group === side)
  return pick ?? show.selected
}
function loadMedia(id: string) {
  const target = safeTarget()
  if (target !== show.selected) {
    const t = show.scene.layers[target]
    const wasEmpty = !t.gen
    if (wasEmpty) { t.group = offAir(); t.opacity = 1; t.blend = 'normal' }
    if (t.gen !== 'media') setGenerator(t, 'media')
    t.mediaId = id
    show.selected = target; highlightSel()
    toast(`Layer ${show.selected + 1} was on air, so “${mediaNames.get(id)}” went to layer ${target + 1} on the off-air side ${t.group}. Check it in PREVIEW, then crossfade.`)
    renderInspector(); refreshAll(); renderMediaSet()
    return
  }
  const l = L()
  const wasEmpty = !l.gen
  if (!wasEmpty) {
    swapLayer(show.selected, () => { if (l.gen !== 'media') setGenerator(l, 'media'); l.mediaId = id; renderInspector(); renderMediaSet() })
    toast(`“${mediaNames.get(id)}” → layer ${show.selected + 1}`)
    return
  }
  setGenerator(l, 'media'); l.blend = 'normal'
  l.mediaId = id
  if (wasEmpty) {
    const sideLive = (l.group === 'A' ? show.crossfade : 1 - show.crossfade) < 0.5
    if (sideLive && !show.blackout) { l.opacity = 0; toast(`“${mediaNames.get(id)}” is ready in layer ${show.selected + 1} at 0: raise its fader to show it.`) }
    else toast(`“${mediaNames.get(id)}” loaded in layer ${show.selected + 1} (side ${l.group}).`)
  } else toast(`“${mediaNames.get(id)}” → layer ${show.selected + 1}`)
  renderInspector(); refreshAll(); renderMediaSet()
}
async function removeMedia(id: string) {
  show.scene.layers.forEach((x) => { if (x.mediaId === id) x.mediaId = '' })
  mediaNames.delete(id); mediaBlobs.delete(id); mediaThumbs.delete(id); engine.removeMedia(id)
  link.send({ type: 'media-remove', id })
  mediaSet = mediaSet.map((x) => (x === id ? null : x)); saveMediaSet()
  await deleteMedia(id)
  renderInspector(); renderMediaSet()
}
const msEl = document.getElementById('mediaset')!
const msFile = el('input', { type: 'file', accept: 'video/*,image/*,.mov,.gif', multiple: true, style: { display: 'none' } }) as HTMLInputElement
let msTarget = 0
msFile.addEventListener('change', () => { addFiles([...(msFile.files ?? [])], msTarget, false); msFile.value = '' })
const safeBtn = toggle('off-air', () => safeLoad, (v) => { safeLoad = v; localStorage.setItem('vj3d.safeload', v ? '1' : '0') }, undefined, 'ms-safe')
safeBtn.title = 'On: a click never replaces what the audience sees. If the selected layer is on air, the media goes to a layer on the off-air side instead. Off: always load into the selected layer.'
function renderMediaSet() {
  msEl.innerHTML = ''
  const pages = el('div', { class: 'ms-pages' })
  for (let p = 0; p < MS_PAGES; p++) {
    const used = mediaSet.slice(p * MS_PAGE, (p + 1) * MS_PAGE).some(Boolean)
    const b = el('button', { class: `ms-page ${p === msPage ? 'on' : ''} ${used ? 'used' : ''}`, title: `Media page ${p + 1}` }, String(p + 1))
    b.addEventListener('click', () => { msPage = p; renderMediaSet() })
    pages.append(b)
  }
  msEl.append(el('div', { class: 'ms-head', title: 'Media set: drop videos or images on a slot. Click a slot to load it into the selected layer. Shift + 1…8 loads slot 1…8 of this page.' },
    el('h4', {}, 'Media set'), el('span', { class: 'hint' }, `click → layer ${show.selected + 1}`), safeBtn, pages), msFile)
  msEl.append(el('div', { class: 'ms-conv', hidden: true }, el('span', {}), button('✕', () => converting?.cancel(), undefined, 'small')))
  showConverting()
  const grid = el('div', { class: 'ms-grid' })
  for (let k = 0; k < MS_PAGE; k++) {
    const idx = msPage * MS_PAGE + k
    const id = mediaSet[idx]
    const users = id ? show.scene.layers.map((x, n) => (x.gen === 'media' && x.mediaId === id ? n + 1 : 0)).filter(Boolean) : []
    const slot = el('div', { 'data-id': id ?? '', class: `ms-slot ${id ? 'full' : ''} ${users.length ? 'used' : ''}`, title: id ? `${mediaNames.get(id) ?? '?'}${users.length ? ` · in layer ${users.join(', ')}` : ''}` : 'Empty: drop a file here or click to browse' },
      id && mediaThumbs.get(id) ? el('img', { src: mediaThumbs.get(id)!, alt: '' }) : null,
      el('span', { class: 'ms-num' }, String(k + 1)),
      k < 8 ? el('span', { class: 'ms-key', title: `Shift + ${k + 1}` }, `⇧${k + 1}`) : null,
      id ? null : el('span', { class: 'ms-plus' }, '+'),
      users.length ? el('span', { class: 'ms-use' }, users.join(',')) : null,
      id ? el('span', { class: 'ms-name' }, mediaNames.get(id) ?? '') : null)
    if (id) {
      const del = el('button', { class: 'ms-del', title: 'Remove from the media set (click twice)' }, '✕')
      del.addEventListener('click', (e) => {
        e.stopPropagation()
        if (!del.classList.contains('armed')) {
          del.classList.add('armed'); del.textContent = users.length ? `delete? (layer ${users.join(',')})` : 'delete?'
          setTimeout(() => { if (del.isConnected) { del.classList.remove('armed'); del.textContent = '✕' } }, 3000)
          return
        }
        removeMedia(id); toast(`Removed “${mediaNames.get(id) ?? 'media'}”`)
      })
      slot.append(del)
    }
    slot.addEventListener('click', () => { if (id) loadMedia(id); else { msTarget = idx; msFile.click() } })
    slot.addEventListener('dragover', (e) => { e.preventDefault(); slot.classList.add('over') })
    slot.addEventListener('dragleave', () => slot.classList.remove('over'))
    slot.addEventListener('drop', (e) => {
      e.preventDefault(); slot.classList.remove('over')
      const files = [...(e.dataTransfer?.files ?? [])]
      if (files.length) addFiles(files, idx, false)
    })
    grid.append(slot)
  }
  msEl.append(grid)
  markPlaying()
  requestAnimationFrame(layout)
}

function renderFxTab() {
  const fx = () => show.scene.fx
  inspector.append(section('Feedback',
    paramRow('Feedback / trails', () => fx().feedback, 'fx.feedback', 0),
    slider({ label: 'Trail zoom', get: () => fx().fbZoom, set: (v) => (fx().fbZoom = v), id: 'fx.fbzoom', def: 0.5 }),
    slider({ label: 'Trail rotate', get: () => fx().fbRot, set: (v) => (fx().fbRot = v), id: 'fx.fbrot', def: 0.5 })))
  inspector.append(section('Space',
    paramRow('Kaleidoscope', () => fx().kaleido, 'fx.kaleido', 0),
    paramRow('Pixelate', () => fx().pixel, 'fx.pixel', 0),
    el('div', { class: 'row' }, el('span', { class: 'lbl' }, 'Mirror'),
      select([{ v: 0, l: 'none' }, { v: 1, l: 'horizontal' }, { v: 2, l: 'vertical' }, { v: 3, l: 'both' }], () => fx().mirror, (v) => (fx().mirror = v as any)))))
  inspector.append(section('Glitch',
    paramRow('RGB split', () => fx().rgb, 'fx.rgb', 0),
    paramRow('Glitch', () => fx().glitch, 'fx.glitch', 0)))
  inspector.append(section('Colour',
    paramRow('Hue shift', () => fx().hueShift, 'fx.hue', 0),
    slider({ label: 'Brightness', get: () => fx().bright, set: (v) => (fx().bright = v), id: 'fx.bright', def: 0.5 }),
    slider({ label: 'Contrast', get: () => fx().contrast, set: (v) => (fx().contrast = v), id: 'fx.contrast', def: 0.5 }),
    slider({ label: 'Saturation (whole output)', get: () => fx().saturation, set: (v) => (fx().saturation = v), id: 'fx.sat', def: 0.5 }),
    slider({ label: 'Posterize', get: () => fx().posterize, set: (v) => (fx().posterize = v), id: 'fx.poster', def: 0 }),
    slider({ label: 'Vignette', get: () => fx().vignette, set: (v) => (fx().vignette = v), id: 'fx.vignette', def: 0.3 }),
    toggle('Invert', () => fx().invert, (v) => (fx().invert = v), 'fx.invert')))
  inspector.append(button('Reset FX', () => {
    const strobe = show.scene.fx.strobe
    show.scene.fx = { ...normalizeShow({}).scene.fx, strobe }
    renderInspector(); refreshAll()
  }, undefined, 'small'))
}

/** Every parameter driven by a modulation source, as clickable links. */
function modUsers(src: string) {
  const out: { label: string; layer: number }[] = []
  show.scene.layers.forEach((l, i) => {
    if (!l.gen) return
    const g = genById(l.gen)
    l.p.forEach((p, k) => { if (p.mod.src === src) out.push({ label: `L${i + 1} ${g?.params[k] ?? 'P' + (k + 1)}`, layer: i }) })
    for (const [n, p] of [['Hue', l.hue], ['Scale', l.scale], ['Rotate', l.rot], ['Pixelate', l.lpix], ['RGB split', l.lrgb]] as const)
      if (p.mod.src === src) out.push({ label: `L${i + 1} ${n}`, layer: i })
  })
  const fx = show.scene.fx as any
  for (const [n, k] of [['Trails', 'feedback'], ['Kaleido', 'kaleido'], ['RGB split', 'rgb'], ['Pixelate', 'pixel'], ['Glitch', 'glitch'], ['Hue shift', 'hueShift']])
    if (fx[k]?.mod?.src === src) out.push({ label: `Output ${n}`, layer: -1 })
  return out
}
function usedBy(src: string, named = false) {
  const users = modUsers(src)
  const box = el('div', { class: 'used-by' }, el('span', { class: 'lbl' }, `${named ? src + ' → ' : 'Used by: '}`))
  if (!users.length) box.append(el('span', { class: 'hint' }, 'nothing yet (pick it in a parameter’s “mod” menu)'))
  for (const u of users) {
    const b = button(u.label, () => {
      if (u.layer >= 0) { show.selected = u.layer; tab = 'layer' } else tab = 'fx'
      tabs.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.tab === tab))
      renderInspector(); highlightSel()
    }, undefined, 'small chip')
    box.append(b)
  }
  return box
}

function renderModTab() {
  const shapes = ['sine', 'tri', 'saw', 'square', 'random'] as const
  const beatOpts = [0.25, 0.5, 1, 2, 4, 8, 16, 32].map((b) => ({ v: b, l: b < 1 ? `1/${1 / b} beat` : `${b} beat${b > 1 ? 's' : ''}` }))
  for (const k of [0, 1] as const) {
    inspector.append(section(`LFO ${k + 1}`,
      el('div', { class: 'row' },
        select(shapes.map((s) => ({ v: s, l: s })), () => show.lfo[k].shape, (v) => (show.lfo[k].shape = v)),
        select(beatOpts, () => show.lfo[k].beats, (v) => (show.lfo[k].beats = v))),
      usedBy(`lfo${k + 1}`)))
  }
  const others = ['bass', 'mid', 'high', 'level', 'beat', 'random'].map((src) => ({ src, u: modUsers(src) })).filter((x) => x.u.length)
  if (others.length) inspector.append(section('Other modulation in use', ...others.map((x) => usedBy(x.src, true))))
  inspector.append(section('Just want it to move?', el('p', { class: 'hint' }, 'Layer tab → “Auto animation” → ✨ Animate makes the selected layer move, breathe, tilt and change colour on the tempo in one click.'),
    button('Go to Auto animation', () => { tab = 'layer'; renderInspector(); requestAnimationFrame(() => [...inspector.querySelectorAll('h4 .fold-t')].find((h) => h.textContent === 'Auto animation')?.scrollIntoView({ block: 'start' })) }, undefined, 'small')))
  inspector.append(section('How modulation works', el('p', { class: 'hint' },
    'Every parameter with a ∿ button can be driven by audio (level, bass, mid, high), drum hits (kick, snare, hat), the stereo image (pan: 0 left … 1 right, width: 0 mono … 1 wide), brightness (dark … bright sound), the beat pulse, LFO 1/2 (synced to BPM) or a random value per beat. The small fader sets the amount (−100…+100). The white tick on a fader shows the live value.')))
  inspector.append(section('MIDI',
    el('p', { class: 'hint' }, 'Click “MIDI learn”, click any fader, button or clip, then move a knob or hit a pad. “sel.*” targets always follow the selected layer.'),
    button('MIDI learn', () => midiBtn.click(), undefined, 'small'),
    button('Clear all MIDI mappings', () => { midi.clear(); showMidiMapped(); toast('MIDI mappings cleared') }, undefined, 'small')))
  const km = Object.entries(keymap)
  inspector.append(section('Keyboard mapping',
    el('p', { class: 'hint' }, 'Click “Key learn”, click any fader, button or clip, then press a key. Your keys win over the built-in ones. A key on a fader switches it between 0 and full.'),
    (() => { const b = el('button', { class: 'small midi' }, 'Key learn'); b.addEventListener('click', () => keyBtn.click()); onRefresh(b, () => { const on = learnHook.active && learnKind === 'key'; b.classList.toggle('on', on); b.textContent = on ? 'Done learning' : 'Key learn' }); return b })(),
    km.length ? el('div', { class: 'keylist' }, ...km.map(([k, id]) => el('div', { class: 'keyitem' }, el('b', {}, keyLabel(k)), el('span', {}, niceId(id)),
      button('✕', () => { delete keymap[k]; localStorage.setItem(KEYMAP, JSON.stringify(keymap)); showMidiMapped(); renderInspector() }, undefined, 'small')))) : el('p', { class: 'hint' }, 'No custom keys yet.'),
    km.length ? button('Clear all keys', () => { keymap = {}; localStorage.setItem(KEYMAP, '{}'); showMidiMapped(); renderInspector() }, undefined, 'small') : null))
}

// ---------------------------------------------------------------- MIDI targets
function registerMidiTargets() {
  const num = (id: string, get: () => { v: number } | null, setter?: (v: number) => void) =>
    midi.register(id, { set: (v) => { if (setter) setter(v); else { const p = get(); if (p) p.v = v } markDirty() } })
  for (let i = 0; i < LAYER_COUNT; i++) {
    const l = () => show.scene.layers[i]
    const n = `L${i + 1}`
    midi.register(`${n}.opacity`, { set: (v) => { l().opacity = v; markDirty() } })
    for (let k = 0; k < 4; k++) num(`${n}.p${k + 1}`, () => l().p[k])
    num(`${n}.hue`, () => l().hue)
    num(`${n}.scale`, () => l().scale)
    num(`${n}.rot`, () => l().rot)
    midi.register(`${n}.key`, { set: (v) => { l().key = v; markDirty() } })
    num(`${n}.pix`, () => l().lpix)
    num(`${n}.rgb`, () => l().lrgb)
    midi.register(`${n}.strobe`, { trigger: () => { l().strobe = !l().strobe; markDirty() } })
    midi.register(`${n}.speed`, { set: (v) => { l().speed = v; markDirty() } })
    midi.register(`${n}.mute`, { trigger: () => { l().mute = !l().mute; markDirty() }, set: (v) => { l().mute = v > 0.5; markDirty() } })
    midi.register(`${n}.solo`, { trigger: () => { l().solo = !l().solo; markDirty() } })
    midi.register(`${n}.random`, { trigger: () => { randomizeLayer(l()); if (l().opacity === 0) l().opacity = 1; renderInspector(); markDirty() } })
    midi.register(`${n}.select`, { trigger: () => { show.selected = i; renderInspector(); highlightSel() } })
    const setL = (k: string, f: (v: number) => void) => midi.register(`${n}.${k}`, { set: (v) => { f(v); markDirty() } })
    setL('sat', (v) => (l().sat = v)); setL('x', (v) => (l().x = v)); setL('y', (v) => (l().y = v))
    setL('bright', (v) => (l().bright = v)); setL('contrast', (v) => (l().contrast = v)); setL('blur', (v) => (l().blur = v))
    setL('tintr', (v) => (l().tint[0] = v)); setL('tintg', (v) => (l().tint[1] = v)); setL('tintb', (v) => (l().tint[2] = v))
    setL('ctol', (v) => (l().ctol = v)); setL('fov', (v) => (l().fov = v))
    num(`${n}.rx`, () => l().rx); num(`${n}.ry`, () => l().ry)
    for (const k of ['move', 'scale', 'rot', 'spin', 'color'] as const) setL('auto.' + k, (v) => { l().auto[k] = v; if (v > 0.001) l().auto.on = true })
    midi.register(`${n}.auto.go`, { trigger: () => { const a = l().auto; a.on = !a.on; if (a.on && autoAmt(a) < 0.001) Object.assign(a, AUTO_PRESET); markDirty() } })
    midi.register(`${n}.auto.stop`, { trigger: () => { Object.assign(l().auto, { move: 0, scale: 0, rot: 0, spin: 0, color: 0, on: false }); markDirty() } })
    setL('vrate', (v) => { l().vid.rate = v; l().vid.bars = 0 })
    setL('vin', (v) => (l().vid.a = Math.min(v, l().vid.b - 0.01))); setL('vout', (v) => (l().vid.b = Math.max(v, l().vid.a + 0.01)))
    midi.register(`${n}.invert`, { trigger: () => { l().invert = !l().invert; markDirty() } })
    midi.register(`${n}.vrev`, { trigger: () => { l().vid.rev = !l().vid.rev; markDirty() } })
    midi.register(`${n}.vrestart`, { trigger: () => restartVideo(i) })
    midi.register(`${n}.vpause`, { trigger: () => { l().vid.pause = !l().vid.pause; markDirty() } })
    for (const m of ['loop', 'ping', 'once'] as const) midi.register(`${n}.vmode.${m}`, { trigger: () => { l().vid.mode = m; markDirty() } })
    for (const k of ['img', 'key', 'lfx'] as const) midi.register(`${n}.on.${k}`, { trigger: () => { l().off[k] = !l().off[k]; markDirty() } })
  }
  for (let k = 0; k < 4; k++) num(`sel.p${k + 1}`, () => L().p[k])
  // the Perform deck: always the selected layer
  for (const [k, f] of [['scale', () => L().scale], ['rot', () => L().rot], ['hue', () => L().hue], ['pix', () => L().lpix], ['rgb', () => L().lrgb], ['rx', () => L().rx]] as const) num(`sel.${k}`, f)
  for (const k of ['sat', 'speed', 'bright', 'contrast', 'blur', 'key'] as const) midi.register(`sel.${k}`, { set: (v) => { L()[k] = v; markDirty() } })
  for (const k of ['img', 'key', 'lfx'] as const) midi.register(`sel.on.${k}`, { trigger: () => { L().off[k] = !L().off[k]; markDirty() } })
  midi.register('sel.auto', { trigger: () => { const a = L().auto; a.on = !a.on; if (a.on && autoAmt(a) < 0.001) Object.assign(a, AUTO_PRESET); markDirty() } })
  midi.register('sel.strobe', { trigger: () => { L().strobe = !L().strobe; markDirty() } })
  midi.register('crossfade', { set: (v) => { show.crossfade = v; markDirty() } })
  midi.register('speed', { set: (v) => { show.masterSpeed = v; markDirty() } })
  midi.register('master', { set: (v) => { show.master = v; markDirty() } })
  midi.register('xf.a', { trigger: () => fadeTo(0) })
  midi.register('xf.b', { trigger: () => fadeTo(1) })
  midi.register('blackout', { trigger: () => { show.blackout = !show.blackout; markDirty() } })
  midi.register('freeze', { trigger: () => { show.freeze = !show.freeze; markDirty() } })
  midi.register('strobe', { trigger: () => { show.scene.fx.strobe = !show.scene.fx.strobe; markDirty() } })
  midi.register('tap', { trigger: () => { clock.tap(performance.now() / 1000); markDirty() } })
  midi.register('autopilot', { trigger: () => { show.autopilot.on = !show.autopilot.on; lastAutoBar = Math.floor(clock.beats / 4); markDirty() } })
  midi.register('randomlook', { trigger: () => randomLook(false) })
  midi.register('resync', { trigger: () => clock.resync() })
  midi.register('autobpm', { trigger: () => { clock.autoBpm = !clock.autoBpm; markDirty() } })
  midi.register('transition', { set: (v) => { show.transition = v * 8; markDirty() } })
  midi.register('audio.gain', { set: (v) => { audio.gain = v * 3; markDirty() } })
  const fx = () => show.scene.fx
  num('fx.feedback', () => fx().feedback)
  num('fx.kaleido', () => fx().kaleido)
  num('fx.pixel', () => fx().pixel)
  num('fx.rgb', () => fx().rgb)
  num('fx.glitch', () => fx().glitch)
  num('fx.hue', () => fx().hueShift)
  for (const [id, key] of [['fx.fbzoom', 'fbZoom'], ['fx.fbrot', 'fbRot'], ['fx.bright', 'bright'], ['fx.contrast', 'contrast'], ['fx.sat', 'saturation'], ['fx.poster', 'posterize'], ['fx.vignette', 'vignette']] as const) {
    midi.register(id, { set: (v) => { (fx() as any)[key] = v; markDirty() } })
  }
  midi.register('fx.mirrorh', { trigger: () => { fx().mirror = (fx().mirror ^ 1) as any; markDirty() } })
  midi.register('fx.mirrorv', { trigger: () => { fx().mirror = (fx().mirror ^ 2) as any; markDirty() } })
  midi.register('fx.invert', { trigger: () => { fx().invert = !fx().invert; markDirty() } })
  for (let i = 0; i < CLIP_COUNT; i++) midi.register(`clip.${i}`, { trigger: () => recallClip(i) })
  midi.register('rec', { trigger: () => (rec ? recStop() : recStart()) })
  midi.register('rec.play', { trigger: () => (play ? recStop() : recPlay()) })
  midi.register('rec.stop', { trigger: () => recStop() })
}

// ---------------------------------------------------------------- keyboard
document.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement
  if (keyLearning) {
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return
    e.preventDefault(); e.stopPropagation(); keyLearned(e); return
  }
  if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return
  if (learnHook.active) {
    if (e.key === 'Escape') { if (learnKind === 'key') setKeyLearn(false); else midiBtn.click() }
    return
  }
  if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat && !document.getElementById('help')!.classList.contains('open') && fireKey(e)) return
  const k = e.key.toLowerCase()
  if ((e.metaKey || e.ctrlKey) && (k === 'z' || k === 'y')) {
    e.preventDefault()
    if (k === 'y' || e.shiftKey) redo(); else undo()
    return
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return
  const help = document.getElementById('help')!
  if (help.classList.contains('open')) {
    if (e.key === 'Escape' || e.key === '?') { e.preventDefault(); help.classList.remove('open') }
    return // keys don't fire the show behind the help
  }
  if (t.getAttribute('role') === 'slider' && (k.startsWith('arrow') || k === 'home' || k === 'end')) return
  if (e.key === 'Home') {
    e.preventDefault()
    const l = L()
    if (l.gen === 'media' && l.mediaId && engine.videoDuration(l.mediaId)) { restartVideo(show.selected); toast(`Layer ${show.selected + 1}: video restarted`) }
    return
  }
  const ci = CLIP_KEYS.indexOf(k)
  if (ci >= 0 && !e.metaKey && !e.ctrlKey) {
    e.preventDefault()
    if (e.shiftKey) storeClip(ci); else recallClip(ci)
    return
  }
  if (e.shiftKey && /^Digit[1-8]$/.test(e.code)) {
    const id = mediaSet[msPage * MS_PAGE + parseInt(e.code.slice(5)) - 1]
    if (id) loadMedia(id)
    return
  }
  if (k >= '1' && k <= '6') { show.selected = parseInt(k) - 1; renderInspector(); highlightSel(); return }
  switch (k) {
    case ' ': e.preventDefault(); clock.tap(performance.now() / 1000); break
    case 'b': show.blackout = !show.blackout; break
    case 'n': randomLook(e.shiftKey); break
    case 'p': show.autopilot.on = !show.autopilot.on; lastAutoBar = Math.floor(clock.beats / 4); toast(`Autopilot ${show.autopilot.on ? 'on' : 'off'}`); break
    case 'z': show.freeze = !show.freeze; break
    case 'x': show.scene.fx.strobe = !show.scene.fx.strobe; break
    case 'm': L().mute = !L().mute; break
    case 'o': openOutput(screens[parseInt(screenSel.value)]); break
    case 'arrowleft': show.crossfade = Math.max(0, show.crossfade - 0.05); break
    case 'arrowright': show.crossfade = Math.min(1, show.crossfade + 0.05); break
    case 'arrowup': L().opacity = Math.min(1, L().opacity + 0.05); break
    case 'arrowdown': L().opacity = Math.max(0, L().opacity - 0.05); break
    case 'enter': clock.resync(); break
    case '?': document.getElementById('help')!.classList.toggle('open'); break
    case '`': setPerform(!document.body.classList.contains('perform')); break
    default: return
  }
  refreshAll()
})

// ---------------------------------------------------------------- loop
let lastT = performance.now()
let fpsFrames = 0, fpsT = performance.now()
let randVal = Math.random(), lastBeatInt = 0
let lastPersist = 0

function tick(renderPreview: boolean) {
  const now = performance.now()
  const dt = Math.min(0.1, (now - lastT) / 1000)
  lastT = now
  audio.update(now / 1000)
  const sr = audio.ctx?.sampleRate ?? 48000
  for (const s of stems) s.update(now / 1000, sr, audio.gain)
  live.update(now / 1000, audio.gain)
  clock.update(dt)
  show.bpm = clock.bpm
  show.autoBpm = clock.autoBpm

  if (transition) {
    const k = Math.min(1, (now - transition.t0) / transition.dur)
    lerpInto(show.scene, transition.from, transition.to, k * k * (3 - 2 * k))
    if (k >= 1) { show.scene = clone(transition.to); transition = null; rebuildAll(false) }
    uiDirty = true
  }

  if (pendingClip && clock.beats >= pendingClip.at) recallClip(pendingClip.i, true)
  if (xfAnim) {
    const k = Math.min(1, (clock.beats - xfAnim.b0) / xfAnim.beats)
    show.crossfade = xfAnim.from + (xfAnim.to - xfAnim.from) * k
    uiDirty = true
    if (k >= 1) xfAnim = null
  }
  if (show.autopilot.on) {
    const bar = Math.floor(clock.beats / 4)
    if (lastAutoBar < 0) lastAutoBar = bar
    if (bar - lastAutoBar >= show.autopilot.bars) {
      lastAutoBar = bar
      const stored = show.clips.map((c, i) => (c.scene ? i : -1)).filter((i) => i >= 0)
      if (show.autopilot.mode === 'clips' && stored.length) {
        const choices = stored.length > 1 ? stored.filter((i) => i !== lastAutoClip) : stored
        lastAutoClip = choices[Math.floor(Math.random() * choices.length)]
        recallClip(lastAutoClip, true)
      } else randomLook(true, 4)
    }
  }

  const bi = Math.floor(clock.beats)
  if (bi !== lastBeatInt) { lastBeatInt = bi; randVal = Math.random() }
  const mods: ModInputs = {
    level: audio.level, bass: audio.bass, mid: audio.mid, high: audio.high,
    beat: clock.pulse, lfo1: clock.lfo(show.lfo[0], 1), lfo2: clock.lfo(show.lfo[1], 2), random: randVal,
    kick: audio.kick, snare: audio.snare, hat: audio.hat, pan: audio.pan, width: audio.width, bright: audio.bright
  }
  stems.forEach((s, i) => { for (const f of STEM_FEATS) mods[`s${i + 1}.${f}`] = s.v[f] })
  live.fill(mods)
  show.scene.layers.forEach((l, i) => (layerTimes[i] += dt * speedRate(l.speed) * speedRate(show.masterSpeed ?? 0.5)))
  const au = {
    level: audio.level, bass: audio.bass, mid: audio.mid, high: audio.high,
    kick: audio.kick, snare: audio.snare, hat: audio.hat, pan: audio.pan, width: audio.width, bright: audio.bright, corr: audio.corr
  }
  // the audience never sees solo: it is a cue on the control-room monitor only
  stepRec(now)
  const vids = stepVideos(dt)
  const frame = buildFrame(show, mods, clock, now / 1000, layerTimes, au, audio.fft, true, vids, audio.stage)
  const cue = show.scene.layers.some((l) => l.solo && l.gen)
  const cueFrame = cue ? buildFrame(show, mods, clock, now / 1000, layerTimes, au, audio.fft, false, vids, audio.stage) : frame
  stepDips(dt, cue ? [frame, cueFrame] : [frame])
  lastFrame = frame
  link.send({ type: 'frame', frame })
  if (renderPreview && previewScale > 0) { engine.render(cueFrame); if (++thumbN % 4 === 0) drawRowThumbs() }

  // output videos follow the playhead carried in each frame (vt / vr)
  if (now - lastPersist > 2000) { lastPersist = now; persist() }

  if (renderPreview) {
    updateMeters(mods)
    updateScrub()
    // live modulation ticks for the selected layer
    const lf = frame.layers[show.selected]
    for (const r of liveRows) {
      const p = L().p[r.idx]
      r.row.setLive(p.mod.src !== 'none' ? lf.p[r.idx] : null)
    }
    if (uiDirty) { uiDirty = false; refreshAll() }
    autoCountdown.textContent = show.autopilot.on ? `next change in ${Math.max(1, show.autopilot.bars - (Math.floor(clock.beats / 4) - lastAutoBar))} bar(s)` : ''
    stateBanner.textContent = show.blackout ? `BLACKOUT — click BLACKOUT again (or the ${keyFor('blackout') ? keyLabel(keyFor('blackout')!) : 'B'} key) to bring visuals back`
      : show.freeze ? 'FROZEN — press Z (or FREEZE) to unfreeze'
      : cue ? 'SOLO = CUE: this monitor shows only the soloed layer(s). The audience still sees the normal mix.' : ''
    stateBanner.className = show.blackout ? 'on blackout' : show.freeze ? 'on' : cue ? 'on cue' : ''
    progLabel.textContent = cue ? 'CUE (solo)' : 'PROGRAM'
    progLabel.classList.toggle('cue', cue)
    nextName.textContent = `side ${offAir()} · click = crossfade (${show.transition > 0.05 ? show.transition.toFixed(1) + ' s' : '1 bar'})`
    previewName.textContent = `layer ${show.selected + 1} · ${genById(L().gen)?.name ?? 'empty'}`
    engine.previewLayer = show.selected
    xfLevels()
    if (now - lastStripT > 200) { lastStripT = now; markStrips(frame) }
    fpsFrames++
    if (now - fpsT > 1000) {
      fpsEl.textContent = `${Math.round((fpsFrames * 1000) / (now - fpsT))} fps`
      fpsFrames = 0; fpsT = now
      refreshAll() // BPM display etc.
      const alive = !!outInfo && outInfoTime > 0 && now - outInfoTime < 2500
      outStatus.textContent = alive && outInfo
        ? `● OUTPUT LIVE · ${outInfo.fullscreen ? 'FULLSCREEN' : 'window only'}`
        : '○ no output window'
      outStatus.title = alive && outInfo ? `${outInfo.w}×${outInfo.h} · ${outInfo.fps} fps · ${outInfo.fullscreen ? 'fullscreen' : 'not fullscreen yet: double-click the output window'}` : 'Click Open output to open the window for the projector'
      outStatus.classList.toggle('live', alive)
      outStatus.classList.toggle('windowed', alive && !!outInfo && !outInfo.fullscreen)
      outStatus.classList.toggle('slow', alive && !!outInfo && outInfo.fps < 45)
      outStatus.title = alive && outInfo && outInfo.fps < 45 ? 'Output below 45 fps: lower Out %, mute unused layers or lighten 3D layers' : ''
    }
  }
}

function updateMeters(m: ModInputs) {
  const g = meters.getContext('2d')!
  const H = meters.height
  g.clearRect(0, 0, meters.width, H)
  const vals = [m.level, m.bass, m.mid, m.high]
  const cols = ['#ddd', '#ff3b3b', '#ffb300', '#36c6ff']
  vals.forEach((v, i) => { g.fillStyle = cols[i]; g.fillRect(i * 12 + 2, H - v * H, 10, v * H) })
  // hits
  ;[m.kick, m.snare, m.hat].forEach((v, i) => {
    g.fillStyle = cols[i + 1]; g.globalAlpha = 0.15 + 0.85 * v
    g.beginPath(); g.arc(55, H - 4 - i * 8, 3, 0, Math.PI * 2); g.fill()
  })
  g.globalAlpha = 1
  // stereo field: x = pan, y = band
  const x0 = 64, w = meters.width - x0 - 2
  g.fillStyle = '#141418'; g.fillRect(x0, 0, w, H)
  g.fillStyle = '#333'; g.fillRect(x0 + w / 2, 0, 1, H)
  const st = audio.stage
  for (let b = 0; b < 64; b++) {
    const e = st[b * 4] / 255
    if (e < 0.03) continue
    const px = x0 + (st[b * 4 + 1] / 255) * w, py = H - 1 - (b / 63) * (H - 2), wd = 1 + (st[b * 4 + 2] / 255) * 10
    g.globalAlpha = Math.min(1, e * 1.3)
    g.fillStyle = `hsl(${200 - b * 3}, 90%, 60%)`
    g.fillRect(px - wd / 2, py - 1, wd, 2)
  }
  g.globalAlpha = 1
  const drawMini = (c: HTMLCanvasElement | undefined, v: { level: number; hit: number; pan: number }) => {
    if (!c || !c.isConnected || !c.offsetParent) return
    const sg = c.getContext('2d')!
    sg.clearRect(0, 0, 60, 12)
    sg.fillStyle = '#ddd'; sg.fillRect(0, 2, v.level * 36, 8)
    sg.fillStyle = '#ff3b3b'; sg.globalAlpha = 0.15 + 0.85 * v.hit; sg.fillRect(39, 2, 6, 8); sg.globalAlpha = 1
    sg.fillStyle = '#36c6ff'; sg.fillRect(48 + v.pan * 10 - 1, 1, 2, 10)
  }
  live.slots.forEach((t, i) => { if (t) drawMini(liveMeters[i], t.v) })
  stems.forEach((s, i) => {
    const c = stemMeters[i]
    if (!c || !c.isConnected || !c.offsetParent) return
    const sg = c.getContext('2d')!
    sg.clearRect(0, 0, 60, 12)
    sg.fillStyle = '#ddd'; sg.fillRect(0, 2, s.v.level * 36, 8)
    sg.fillStyle = '#ff3b3b'; sg.globalAlpha = 0.15 + 0.85 * s.v.hit; sg.fillRect(39, 2, 6, 8); sg.globalAlpha = 1
    sg.fillStyle = '#36c6ff'; sg.fillRect(48 + s.v.pan * 10 - 1, 1, 2, 10)
  })
  if (audio.source !== 'none' && !audio.stereo) {
    g.fillStyle = '#ffb300'; g.font = '9px sans-serif'; g.fillText('MONO', x0 + 2, 9)
  }
  beatLed.style.opacity = String(0.15 + m.beat * 0.85)
}

function loop() {
  requestAnimationFrame(loop)
  tick(true)
}

// When the control tab is hidden, rAF stops; keep feeding the output from a worker timer.
const timerWorker = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 16)'], { type: 'text/javascript' })))
timerWorker.onmessage = () => { if (document.hidden) tick(false) }

function persist() { saveShow(show) }

function rebuildAll(resetTab = true) {
  if (resetTab) clock.setBpm(show.bpm)
  renderMixer()
  renderInspector()
  renderClips()
  renderQuickFx()
  renderDeck()
  renderMediaSet()
  refreshAll()
}

// ---------------------------------------------------------------- boot
async function boot() {
  layout()
  window.addEventListener('resize', layout)
  new ResizeObserver(layout).observe(leftCol)
  registerMidiTargets()
  rebuildAll()
  document.body.classList.toggle('compact', localStorage.getItem('vj3d.compact') === '1')
  setPerform(localStorage.getItem('vj3d.perform') === '1')
  lastSnap = snap(); refreshUndo()
  const stored = await allMedia()
  for (const m of stored) { registerMedia(m.id, m.name, m.blob); placeInMediaSet(m.id) }
  mediaSet = mediaSet.map((x) => (x && mediaNames.has(x) ? x : null)); saveMediaSet()
  renderMediaSet()
  if (stored.length) renderInspector()
  if ('getScreenDetails' in window) {
    // only query silently if already permitted
    try {
      const st = await navigator.permissions.query({ name: 'window-management' as any })
      if (st.state === 'granted') { await detectScreens(); renderScreens() }
    } catch { /* ignore */ }
  }
  loop()
  window.addEventListener('beforeunload', persist)
}
boot()
