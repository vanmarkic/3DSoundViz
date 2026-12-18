// Control room: preview monitors, 6-layer mixer, inspector, FX, clip bank, audio/BPM, MIDI, output routing.
import { Engine } from '../engine'
import { AudioEngine, type AudioSource } from '../audio'
import { Clock } from '../clock'
import { Link, type Msg } from '../sync'
import { Midi } from '../midi'
import { putMedia, deleteMedia, allMedia } from '../store'
import { DEFAULT_CODE, GENERATORS, genById } from '../gen'
import { parseIsf, isfNorm, isfValue, ISF_EXAMPLE } from '../isf'
import {
  buildFrame, clone, defaultShow, lerpInto, randomizeLayer, randomizeScene, loadShow, makeLayer, normalizeShow, saveShow, setGenerator, speedRate,
  type ModInputs
} from '../state'
import { BLEND_MODES, CLIP_COUNT, LAYER_COUNT, type Frame, type LayerState, type Scene, type ShowState } from '../types'
import { el, slider, toggle, button, select, paramRow, refreshAll, onRefresh, learnHook } from './ui'

// ---------------------------------------------------------------- state
let show: ShowState = loadShow() ?? defaultShow()
const clock = new Clock()
clock.bpm = show.bpm
clock.autoBpm = show.autoBpm
const audio = new AudioEngine()
const midi = new Midi()
const layerTimes = new Array(LAYER_COUNT).fill(0).map(() => Math.random() * 100)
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

const L = () => show.scene.layers[show.selected]
const markDirty = () => (uiDirty = true)

audio.onOnset = (t) => clock.onset(t)

// ---------------------------------------------------------------- engine + link
const monitor = document.getElementById('monitor') as HTMLCanvasElement
monitor.addEventListener('webglcontextlost', (e) => { e.preventDefault(); persist(); setTimeout(() => location.reload(), 500) })
const engine = new Engine(monitor, { thumbs: !location.search.includes('nothumbs'), preserve: !location.search.includes('nopreserve') })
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
const leftCol = document.getElementById('left')!
const stateBanner = document.getElementById('state-banner')!
function layout() {
  // fit the monitor so master + clip bank stay visible under it
  const availH = Math.max(240, window.innerHeight * (document.body.classList.contains('perform') ? 0.5 : 0.55))
  const w = Math.min(leftCol.clientWidth - 16, (availH - 4) / (1 / outAspect + 1 / ((LAYER_COUNT + 1) * 16 / 9)))
  const thumbH = w / (LAYER_COUNT + 1) / (16 / 9)
  const h = Math.round(w / outAspect + thumbH + 4)
  monitor.style.width = `${w}px`
  ;(monitor.parentElement as HTMLElement).style.width = `${w}px`
  monitor.style.height = `${h}px`
  engine.setSize(w, h, Math.max(0.25, previewScale))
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

const meters = el('canvas', { class: 'meters', width: 120, height: 28 }) as HTMLCanvasElement
const bpmVal = el('input', { class: 'bpm', type: 'number', min: 40, max: 220, step: 0.1 }) as HTMLInputElement
bpmVal.addEventListener('change', () => { clock.setBpm(parseFloat(bpmVal.value) || 120); clock.autoBpm = false; refreshAll() })
onRefresh(bpmVal, () => { if (document.activeElement !== bpmVal) bpmVal.value = clock.bpm.toFixed(1) })
const beatLed = el('span', { class: 'led' })
const midiBtn = el('button', { class: 'midi' }, 'MIDI learn')
midiBtn.addEventListener('click', async () => {
  if (!midi.available) {
    const ok = await midi.init()
    if (!ok) { toast('Web MIDI not available (use Chrome/Edge, allow MIDI).'); return }
    toast(`MIDI inputs: ${midi.inputs.join(', ') || 'none found'}`)
  }
  learnHook.active = !learnHook.active
  midi.learning = null
  document.body.classList.toggle('learning', learnHook.active)
  midiBtn.classList.toggle('on', learnHook.active)
  if (learnHook.active) toast('MIDI learn: click a control, then move a knob/press a pad. Click MIDI learn again to finish.')
})
learnHook.pick = (id, node) => {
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
    n.classList.toggle('mapped', !!midi.keyFor((n as HTMLElement).dataset.midi!))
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
  modeBtn.innerHTML = on ? '<span class="dim">Edit</span> | <b>● Perform</b>' : '<b>✎ Edit</b> | <span class="dim">Perform</span>'
  modeBtn.classList.toggle('on', on)
  localStorage.setItem('vj3d.perform', on ? '1' : '0')
  requestAnimationFrame(layout)
}
modeBtn.addEventListener('click', () => setPerform(!document.body.classList.contains('perform')))

top.append(
  el('div', { class: 'brand' }, el('b', {}, '3D'), 'SoundViz', el('small', {}, ' VJ')),
  el('div', { class: 'grp' },
    button('Open output', () => openOutput(screens[parseInt(screenSel.value)]), undefined, 'primary'),
    screenSel,
    button('Find screens', async () => { await detectScreens(); renderScreens(); if (screens.length) toast(`${screens.length} screen(s) found`) }, undefined, 'edit-only'),
    button('Fullscreen', () => {
      link.send({ type: 'cmd', cmd: 'fullscreen' })
      setTimeout(() => {
        if (!outInfo || performance.now() - outInfoTime > 2500) toast('No output window open yet: click Open output first.')
        else if (!outInfo.fullscreen) toast('The browser needs one click on the output window itself: double-click it (or press F there) to go fullscreen.')
      }, 1300)
    }),
    button('Identify', () => { link.send({ type: 'cmd', cmd: 'identify' }); toast(outInfo ? 'The output window shows “OUTPUT” for 2 s: look at the projector.' : 'No output window open.') }, undefined, 'edit-only'),
    button('Close', () => link.send({ type: 'cmd', cmd: 'close' }), undefined, 'edit-only'),
    select([{ v: 1, l: 'Out 100%' }, { v: 0.75, l: 'Out 75%' }, { v: 0.5, l: 'Out 50%' }], () => show.outScale,
      (v) => { show.outScale = v; link.send({ type: 'scale', scale: v }) }, 'edit-only'),
    outStatus),
  el('div', { class: 'grp' }, el('span', { class: 'lbl' }, 'Audio'), audioSel, devSel, fileInput,
    slider({ label: 'Gain', get: () => audio.gain / 3, set: (v) => (audio.gain = v * 3), def: 1 / 3, fmt: (v) => `${(v * 3).toFixed(1)}×`, cls: 'mini', id: 'audio.gain' }),
    meters),
  el('div', { class: 'grp' }, el('span', { class: 'lbl' }, 'BPM'), bpmVal, beatLed,
    button('TAP', () => { clock.tap(performance.now() / 1000); refreshAll() }, 'tap', 'tap'),
    button('½', () => { clock.setBpm(clock.bpm / 2); refreshAll() }),
    button('×2', () => { clock.setBpm(clock.bpm * 2); refreshAll() }),
    button('Sync', () => clock.resync(), 'resync'),
    toggle('Auto BPM', () => clock.autoBpm, (v) => (clock.autoBpm = v), 'autobpm')),
  el('div', { class: 'grp' }, modeBtn, el('span', { class: 'grp edit-only' }, midiBtn,
    button('Save show', () => {
      persist()
      const blob = new Blob([JSON.stringify(show, null, 1)], { type: 'application/json' })
      const a = el('a', { href: URL.createObjectURL(blob), download: `vj-show-${new Date().toISOString().slice(0, 10)}.json` })
      a.click()
    }),
    button('Load show', () => showFile.click()), showFile,
    button('Reset', () => {
      if (!confirm('Reset the whole show (layers, FX, clips)?')) return
      show = defaultShow(); rebuildAll()
    }),
    ),
    button('Help', () => document.getElementById('help')!.classList.toggle('open')),
    fpsEl)
)

// ---------------------------------------------------------------- master + clips (left column)
const master = document.getElementById('master')!
const xfader = slider({ label: 'Crossfader  A ◀ ▶ B', get: () => show.crossfade, set: (v) => (show.crossfade = v), id: 'crossfade', def: 0.5, fmt: (v) => (v < 0.02 ? 'A' : v > 0.98 ? 'B' : `${Math.round(v * 100)}`), cls: 'xfader' })
master.append(
  el('div', { class: 'row' },
    button('A', () => fadeTo(0), 'xf.a', 'ab'),
    xfader,
    button('B', () => fadeTo(1), 'xf.b', 'ab')),
  el('div', { class: 'row' },
    slider({ label: 'Master', get: () => show.master, set: (v) => (show.master = v), id: 'master', def: 1 }),
    slider({ label: 'Global speed (calm ◀ ▶ wild)', get: () => show.masterSpeed ?? 0.5, set: (v) => (show.masterSpeed = v), id: 'speed', def: 0.5, fmt: (v) => `${speedRate(v).toFixed(2)}×` }),
    toggle('BLACKOUT', () => show.blackout, (v) => (show.blackout = v), 'blackout', 'danger'),
    toggle('FREEZE', () => show.freeze, (v) => (show.freeze = v), 'freeze'),
    toggle('STROBE', () => show.scene.fx.strobe, (v) => (show.scene.fx.strobe = v), 'strobe'),
    select([{ v: 0.25, l: 'strobe ¼ beat' }, { v: 0.5, l: 'strobe ½ beat' }, { v: 1, l: 'strobe 1 beat' }, { v: 2, l: 'strobe 2 beats' }], () => show.scene.fx.strobeDiv, (v) => (show.scene.fx.strobeDiv = v)),
    select([{ v: 1, l: 'Monitor quality HQ' }, { v: 0.75, l: 'Monitor quality 75%' }, { v: 0.5, l: 'Monitor quality 50%' }, { v: 0, l: 'Monitor off' }], () => previewScale,
      (v) => { previewScale = v; localStorage.setItem('vj3d.preview', String(v)); layout() }))
)

const clipsEl = document.getElementById('clips')!
const CLIP_KEYS = 'qwertyuiasdfghjk'
const autoCountdown = el('span', { class: 'countdown' })
function renderClips() {
  clipsEl.innerHTML = ''
  clipsEl.append(el('div', { class: 'clips-head' },
    el('span', {}, 'Clips — empty pad: click to store · full pad: click to recall, shift-click to overwrite, alt-click to clear'),
    el('span', { class: 'trans' }, slider({ label: 'Fade', get: () => show.transition / 8, set: (v) => (show.transition = v * 8), fmt: (v) => `${(v * 8).toFixed(1)}s`, def: 0, cls: 'mini', id: 'transition' }))),
    el('div', { class: 'row auto-row' },
      el('span', { class: 'lbl' }, 'Launch'),
      select([{ v: 0, l: 'now' }, { v: 1, l: 'next beat' }, { v: 4, l: 'next bar' }], () => show.quantize, (v) => (show.quantize = v)),
      toggle('AUTOPILOT', () => show.autopilot.on, (v) => { show.autopilot.on = v; lastAutoBar = Math.floor(clock.beats / 4) }, 'autopilot', 'auto'),
      autoCountdown,
      el('span', { class: 'lbl' }, 'every'),
      select([2, 4, 8, 16, 32].map((b) => ({ v: b, l: `${b} bars` })), () => show.autopilot.bars, (v) => (show.autopilot.bars = v)),
      select([{ v: 'random', l: 'random looks' }, { v: 'clips', l: 'stored clips' }] as const, () => show.autopilot.mode, (v) => (show.autopilot.mode = v)),
      button('Random look (N)', () => randomLook(false), 'randomlook')))
  const grid = el('div', { class: 'clip-grid' })
  show.clips.forEach((c, i) => {
    const b = el('button', { class: `clip ${c.scene ? 'full' : ''}`, title: c.name },
      c.thumb ? el('img', { src: c.thumb }) : null,
      el('span', { class: 'key' }, CLIP_KEYS[i].toUpperCase()),
      el('span', { class: 'name' }, c.scene ? c.name : ''))
    b.dataset.midi = `clip.${i}`
    b.addEventListener('pointerdown', (e) => {
      if (learnHook.active) { e.preventDefault(); learnHook.pick(`clip.${i}`, b); return }
    })
    b.addEventListener('click', (e) => {
      if (learnHook.active) return
      if (e.altKey) { show.clips[i] = { name: `Clip ${i + 1}`, scene: null, thumb: null }; renderClips(); return }
      if (e.shiftKey || !c.scene) storeClip(i)
      else recallClip(i)
    })
    grid.append(b)
  })
  clipsEl.append(grid)
  showMidiMapped()
}

function markPending() {
  clipsEl.querySelectorAll('.clip').forEach((b, k) => b.classList.toggle('pending', pendingClip?.i === k))
}

/** Off-air group = the one the crossfader is away from. */
const offAir = (): 'A' | 'B' => (show.crossfade < 0.5 ? 'B' : 'A')

/** Build a random look on the off-air group, then (optionally) crossfade to it over `beats`. */
/** Crossfade to a side over the clip Fade time (or 1 beat when Fade is 0). Shift-click/double press = cut. */
function fadeTo(to: number) {
  const secs = show.transition > 0.05 ? show.transition : 60 / clock.bpm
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

function storeClip(i: number) {
  show.clips[i] = { name: `Clip ${i + 1}`, scene: clone(show.scene), thumb: grabThumb() }
  renderClips()
  toast(`Stored clip ${CLIP_KEYS[i].toUpperCase()}`)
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
    return
  }
  pendingClip = null
  markPending()
  toast(`Clip ${CLIP_KEYS[i].toUpperCase()} recalled`)
  const target = clone(c.scene)
  if (show.transition > 0.05) {
    // switch generators now, fade numbers over the transition time
    const from = clone(show.scene)
    show.scene.layers.forEach((l, k) => {
      const t = target.layers[k]
      if (l.gen !== t.gen) { from.layers[k].opacity = 0; l.opacity = 0 }
      Object.assign(l, { gen: t.gen, mediaId: t.mediaId, text: t.text, blend: t.blend, group: t.group, mute: t.mute, solo: t.solo, mirror: t.mirror, invert: t.invert })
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
const mixer = document.getElementById('mixer')!
function renderMixer() {
  mixer.innerHTML = ''
  show.scene.layers.forEach((_, i) => {
    const l = () => show.scene.layers[i]
    const name = el('div', { class: 'gen-name' })
    onRefresh(name, () => { name.textContent = genById(l().gen)?.name ?? '— empty —' })
    const strip = el('div', { class: 'strip' },
      el('div', { class: 'strip-head' }, el('span', { class: 'num' }, String(i + 1)), name),
      slider({ label: 'Opacity', get: () => l().opacity, set: (v) => (l().opacity = v), id: `L${i + 1}.opacity`, def: 1, vertical: true }),
      select(BLEND_MODES.map((b) => ({ v: b, l: BLEND_LABEL[b] })), () => l().blend, (v) => (l().blend = v), 'blend'),
      el('div', { class: 'btns' },
        toggle('M', () => l().mute, (v) => (l().mute = v), `L${i + 1}.mute`, 'mute'),
        toggle('S', () => l().solo, (v) => (l().solo = v), `L${i + 1}.solo`, 'solo'),
        toggle(l().group, () => l().group === 'B', (v) => (l().group = v ? 'B' : 'A'), `L${i + 1}.group`, 'grp')))
    const grpBtn = strip.querySelector('.grp') as HTMLButtonElement
    onRefresh(grpBtn, () => (grpBtn.textContent = l().group))
    strip.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button, select')) return
      if (show.selected !== i) { show.selected = i; renderInspector(); highlightSel() }
    })
    onRefresh(strip, () => { strip.classList.toggle('empty', !l().gen); strip.classList.toggle('muted', l().mute); strip.dataset.group = l().group })
    mixer.append(strip)
  })
  highlightSel()
}
function renderQuickFx() {
  const q = document.getElementById('quickfx')!
  q.innerHTML = ''
  const fx = () => show.scene.fx
  q.append(el('h4', {}, 'Quick FX (all FX: Master FX tab in Edit mode)'),
    slider({ label: 'Trails', get: () => fx().feedback.v, set: (v) => (fx().feedback.v = v), id: 'fx.feedback', def: 0 }),
    slider({ label: 'Kaleido', get: () => fx().kaleido.v, set: (v) => (fx().kaleido.v = v), id: 'fx.kaleido', def: 0 }),
    slider({ label: 'RGB split', get: () => fx().rgb.v, set: (v) => (fx().rgb.v = v), id: 'fx.rgb', def: 0 }),
    slider({ label: 'Glitch', get: () => fx().glitch.v, set: (v) => (fx().glitch.v = v), id: 'fx.glitch', def: 0 }),
    slider({ label: 'Pixelate', get: () => fx().pixel.v, set: (v) => (fx().pixel.v = v), id: 'fx.pixel', def: 0 }),
    slider({ label: 'Hue shift', get: () => fx().hueShift.v, set: (v) => (fx().hueShift.v = v), id: 'fx.hue', def: 0 }),
    el('div', { class: 'row' },
      toggle('Mirror H', () => (fx().mirror & 1) === 1, (v) => (fx().mirror = ((fx().mirror & 2) | (v ? 1 : 0)) as any), 'fx.mirrorh'),
      toggle('Mirror V', () => (fx().mirror & 2) === 2, (v) => (fx().mirror = ((fx().mirror & 1) | (v ? 2 : 0)) as any), 'fx.mirrorv'),
      toggle('Invert', () => fx().invert, (v) => (fx().invert = v), 'fx.invert')))
}

function highlightSel() {
  mixer.querySelectorAll('.strip').forEach((s, i) => s.classList.toggle('sel', i === show.selected))
  document.querySelectorAll('#thumb-labels span').forEach((s, i) => s.classList.toggle('sel', i === show.selected))
}

// thumbnail labels (click to select layer)
const thumbLabels = document.getElementById('thumb-labels')!
{
  const s = el('span', { class: 'next', title: 'Off-air side: what the crossfader would bring on screen' }, 'OFF-AIR')
  onRefresh(s, () => (s.textContent = `NEXT · ${show.crossfade < 0.5 ? 'B' : 'A'}`))
  queueMicrotask(() => thumbLabels.append(s))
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

function section(title: string, ...children: (Node | null)[]) {
  return el('section', { class: 'sec' }, el('h4', {}, title), ...children)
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
      const b = el('button', { class: `gen ${l.gen === g.id ? 'on' : ''}` }, g.name)
      b.addEventListener('click', () => {
        const wasEmpty = !L().gen
        setGenerator(L(), g.id)
        if (g.id === 'isf') parseIsf(L().isf).mapped.forEach((inp, k) => { L().p[k].v = isfNorm(inp) })
        // a new layer over visible ones should not hide them
        const below = show.scene.layers.slice(0, show.selected).some((x) => x.gen && !x.mute && x.opacity > 0)
        if (wasEmpty && below) {
          if (g.id === 'text') { L().key = 0.1 } else if (L().blend === 'normal') L().blend = 'screen'
        }
        renderInspector(); refreshAll()
      })
      row.append(b)
    }
    lib.append(row)
  }
  lib.append(el('div', { class: 'lib-row' }, button('🎲 Random layer', () => {
    randomizeLayer(L()); if (L().opacity === 0) L().opacity = 1
    renderInspector(); refreshAll()
  }, `L${i + 1}.random`, 'small'), button('Clear layer', () => {
    const grp = L().group
    show.scene.layers[i] = makeLayer('', grp)
    renderInspector(); refreshAll()
  }, undefined, 'small')))
  const onAir = el('span', { class: 'onair' })
  onRefresh(onAir, () => {
    const lf = lastFrame?.layers[i]
    const live = !!lf && lf.opacity > 0.01 && !show.blackout
    onAir.textContent = live ? '● ON AIR — changes are seen by the audience' : '○ off air'
    onAir.classList.toggle('live', live)
  })
  inspector.append(section(`Layer ${i + 1} — generator`, onAir, lib))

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
  if (g.id === 'media') inspector.append(section('Media pool', mediaPool()))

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

  inspector.append(section('Colour & time',
    paramRow('Hue', () => L().hue, id('hue')),
    slider({ label: 'Saturation', get: () => L().sat, set: (v) => (L().sat = v), id: id('sat'), def: 0.85 }),
    slider({ label: 'Speed', get: () => L().speed, set: (v) => (L().speed = v), id: id('speed'), def: 0.5, fmt: (v) => `${speedRate(v).toFixed(2)}×` })))

  inspector.append(section('Transform',
    paramRow('Scale', () => L().scale, id('scale'), 0.5),
    paramRow('Rotate', () => L().rot, id('rot'), 0.5),
    slider({ label: 'Position X', get: () => L().x, set: (v) => (L().x = v), id: id('x'), def: 0.5 }),
    slider({ label: 'Position Y', get: () => L().y, set: (v) => (L().y = v), id: id('y'), def: 0.5 }),
    el('div', { class: 'row' },
      el('span', { class: 'lbl' }, 'Mirror'),
      select([{ v: 0, l: 'none' }, { v: 1, l: 'horizontal' }, { v: 2, l: 'vertical' }, { v: 3, l: 'both' }], () => L().mirror, (v) => (L().mirror = v as any)),
      toggle('Invert', () => L().invert, (v) => (L().invert = v), id('invert')))))

  inspector.append(section('Layer FX',
    slider({ label: 'Luma key (black = transparent)', get: () => L().key, set: (v) => (L().key = v), id: id('key'), def: 0 }),
    paramRow('Pixelate', () => L().lpix, id('pix'), 0),
    paramRow('RGB split', () => L().lrgb, id('rgb'), 0),
    el('div', { class: 'row' }, toggle('Beat strobe', () => L().strobe, (v) => (L().strobe = v), id('strobe')))))
}

function mediaPool() {
  const box = el('div', { class: 'pool' })
  const input = el('input', { type: 'file', accept: 'video/*,image/*', multiple: true, style: { display: 'none' } }) as HTMLInputElement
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
      button('✕', async () => {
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

async function addFiles(files: File[]) {
  for (const f of files) {
    if (!/^(video|image)\//.test(f.type)) { toast(`Skipped ${f.name}: not a video or image`); continue }
    const id = `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    registerMedia(id, f.name, f)
    L().mediaId = id
    try { await putMedia({ id, name: f.name, blob: f }) } catch { toast('Could not store media for next session (storage full?)') }
  }
  renderInspector()
}

function registerMedia(id: string, name: string, blob: Blob) {
  mediaNames.set(id, name)
  mediaBlobs.set(id, blob)
  engine.addMedia(id, blob)
  link.send({ type: 'media-add', id, blob })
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
    slider({ label: 'Saturation', get: () => fx().saturation, set: (v) => (fx().saturation = v), id: 'fx.sat', def: 0.5 }),
    slider({ label: 'Posterize', get: () => fx().posterize, set: (v) => (fx().posterize = v), id: 'fx.poster', def: 0 }),
    slider({ label: 'Vignette', get: () => fx().vignette, set: (v) => (fx().vignette = v), id: 'fx.vignette', def: 0.3 }),
    toggle('Invert', () => fx().invert, (v) => (fx().invert = v), 'fx.invert')))
  inspector.append(button('Reset FX', () => {
    const strobe = show.scene.fx.strobe
    show.scene.fx = { ...normalizeShow({}).scene.fx, strobe }
    renderInspector(); refreshAll()
  }, undefined, 'small'))
}

function renderModTab() {
  const shapes = ['sine', 'tri', 'saw', 'square', 'random'] as const
  const beatOpts = [0.25, 0.5, 1, 2, 4, 8, 16, 32].map((b) => ({ v: b, l: b < 1 ? `1/${1 / b} beat` : `${b} beat${b > 1 ? 's' : ''}` }))
  for (const k of [0, 1] as const) {
    inspector.append(section(`LFO ${k + 1}`,
      el('div', { class: 'row' },
        select(shapes.map((s) => ({ v: s, l: s })), () => show.lfo[k].shape, (v) => (show.lfo[k].shape = v)),
        select(beatOpts, () => show.lfo[k].beats, (v) => (show.lfo[k].beats = v)))))
  }
  inspector.append(section('How modulation works', el('p', { class: 'hint' },
    'Every parameter with a “—” menu can be driven by audio (level, bass, mid, high), the beat pulse, LFO 1/2 (synced to BPM) or a random value per beat. The small fader sets the amount (−100…+100). The white tick on a fader shows the live value.')))
  inspector.append(section('MIDI',
    el('p', { class: 'hint' }, 'Click “MIDI learn”, click any fader, button or clip, then move a knob or hit a pad. “sel.*” targets always follow the selected layer.'),
    button('Clear all MIDI mappings', () => { midi.clear(); showMidiMapped(); toast('MIDI mappings cleared') }, undefined, 'small')))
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
  }
  for (let k = 0; k < 4; k++) num(`sel.p${k + 1}`, () => L().p[k])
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
}

// ---------------------------------------------------------------- keyboard
document.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement
  if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return
  const k = e.key.toLowerCase()
  const ci = CLIP_KEYS.indexOf(k)
  if (ci >= 0 && !e.metaKey && !e.ctrlKey) {
    e.preventDefault()
    if (e.shiftKey) storeClip(ci); else recallClip(ci)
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
let lastPersist = 0, lastVideoSync = 0

function tick(renderPreview: boolean) {
  const now = performance.now()
  const dt = Math.min(0.1, (now - lastT) / 1000)
  lastT = now
  audio.update(now / 1000)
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
    beat: clock.pulse, lfo1: clock.lfo(show.lfo[0], 1), lfo2: clock.lfo(show.lfo[1], 2), random: randVal
  }
  show.scene.layers.forEach((l, i) => (layerTimes[i] += dt * speedRate(l.speed) * speedRate(show.masterSpeed ?? 0.5)))
  const frame = buildFrame(show, mods, clock, now / 1000, layerTimes,
    { level: audio.level, bass: audio.bass, mid: audio.mid, high: audio.high }, audio.fft)
  lastFrame = frame
  link.send({ type: 'frame', frame })
  if (renderPreview && previewScale > 0) engine.render(frame)

  // keep output videos in sync with the control-room copies
  if (now - lastVideoSync > 1000) {
    lastVideoSync = now
    const used = new Set(show.scene.layers.filter((l) => l.gen === 'media' && l.mediaId).map((l) => l.mediaId))
    for (const id of used) {
      const t = engine.videoTime(id)
      if (t !== null) link.send({ type: 'video-sync', id, time: t })
    }
  }
  if (now - lastPersist > 2000) { lastPersist = now; persist() }

  if (renderPreview) {
    updateMeters(mods)
    // live modulation ticks for the selected layer
    const lf = frame.layers[show.selected]
    for (const r of liveRows) {
      const p = L().p[r.idx]
      r.row.setLive(p.mod.src !== 'none' ? lf.p[r.idx] : null)
    }
    if (uiDirty) { uiDirty = false; refreshAll() }
    autoCountdown.textContent = show.autopilot.on ? `next change in ${Math.max(1, show.autopilot.bars - (Math.floor(clock.beats / 4) - lastAutoBar))} bar(s)` : ''
    stateBanner.textContent = show.blackout ? 'BLACKOUT — click BLACKOUT again (or the B key) to bring visuals back' : show.freeze ? 'FROZEN — press Z to unfreeze' : ''
    stateBanner.className = show.blackout ? 'on blackout' : show.freeze ? 'on' : ''
    fpsFrames++
    if (now - fpsT > 1000) {
      fpsEl.textContent = `${Math.round((fpsFrames * 1000) / (now - fpsT))} fps`
      fpsFrames = 0; fpsT = now
      refreshAll() // BPM display etc.
      const alive = !!outInfo && outInfoTime > 0 && now - outInfoTime < 2500
      outStatus.textContent = alive && outInfo
        ? `● OUTPUT LIVE ${outInfo.w}×${outInfo.h} · ${outInfo.fps} fps · ${outInfo.fullscreen ? 'FULLSCREEN' : 'window (not fullscreen)'}`
        : '○ no output window'
      outStatus.classList.toggle('live', alive)
      outStatus.classList.toggle('windowed', alive && !!outInfo && !outInfo.fullscreen)
      outStatus.classList.toggle('slow', alive && !!outInfo && outInfo.fps < 45)
      outStatus.title = alive && outInfo && outInfo.fps < 45 ? 'Output below 45 fps: lower Out %, mute unused layers or lighten 3D layers' : ''
    }
  }
}

function updateMeters(m: ModInputs) {
  const g = meters.getContext('2d')!
  g.clearRect(0, 0, 120, 28)
  const vals = [m.level, m.bass, m.mid, m.high]
  const cols = ['#ddd', '#ff3b3b', '#ffb300', '#36c6ff']
  vals.forEach((v, i) => { g.fillStyle = cols[i]; g.fillRect(i * 30 + 2, 28 - v * 28, 26, v * 28) })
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
  refreshAll()
}

// ---------------------------------------------------------------- boot
async function boot() {
  layout()
  window.addEventListener('resize', layout)
  new ResizeObserver(layout).observe(leftCol)
  registerMidiTargets()
  rebuildAll()
  setPerform(localStorage.getItem('vj3d.perform') === '1')
  const stored = await allMedia()
  for (const m of stored) registerMedia(m.id, m.name, m.blob)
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
