// Show state defaults, persistence helpers, and modulation -> Frame resolution.
import { DEFAULT_CODE, genById } from './gen'
import { ISF_EXAMPLE } from './isf'
import type { Clock } from './clock'
import {
  BLEND_MODES, CLIP_COUNT, LAYER_COUNT,
  type FxState, type Frame, type LayerState, type Mod, type Param, type Scene, type ShowState, type VideoPlay, type AutoAnim, type StereoIn
} from './types'

const P = (v: number, src: Mod['src'] = 'none', amt = 0): Param => ({ v, mod: { src, amt } })

export function makeLayer(gen = '', group: 'A' | 'B' = 'A'): LayerState {
  const g = genById(gen)
  const d = g?.defaults ?? [0.5, 0.5, 0.5, 0.5]
  return {
    gen, mediaId: '', text: 'VJ', code: DEFAULT_CODE, isf: ISF_EXAMPLE, opacity: gen ? 1 : 0, blend: 'normal', group, mute: false, solo: false, speed: 0.5,
    p: d.map((v) => P(v)), hue: P(Math.random()), sat: 0.85, scale: P(0.5), rot: P(0.5), x: 0.5, y: 0.5, mirror: 0, invert: false,
    lpix: P(0), lrgb: P(0), key: 0, strobe: false, vid: defaultVid(),
    bright: 0.5, contrast: 0.5, tint: [1, 1, 1], blur: 0, ckey: [0, 1, 0], ctol: 0, swap: 0,
    rx: P(0.5), ry: P(0.5), fov: 0.5, auto: defaultAuto(), off: { img: false, key: false, lfx: false }
  }
}

export const defaultAuto = (): AutoAnim => ({ move: 0, scale: 0, rot: 0, spin: 0, color: 0, beats: 8, style: 'smooth', on: false })
const NO_AUTO: AutoAnim = { move: 0, scale: 0, rot: 0, spin: 0, color: 0, beats: 8, style: 'smooth', on: false }
export const defaultVid = (): VideoPlay => ({ rate: 0.5, rev: false, mode: 'loop', a: 0, b: 1, bars: 0 })

export function setGenerator(l: LayerState, gen: string) {
  const g = genById(gen)
  l.gen = gen
  if (g) l.p = g.defaults.map((v) => P(v))
  if (l.opacity === 0) l.opacity = 1
}

export function defaultFx(): FxState {
  return {
    feedback: P(0), fbZoom: 0.55, fbRot: 0.5, kaleido: P(0), rgb: P(0), pixel: P(0), glitch: P(0), hueShift: P(0),
    bright: 0.5, contrast: 0.5, saturation: 0.5, posterize: 0, invert: false, mirror: 0, vignette: 0.3, strobe: false, strobeDiv: 1
  }
}

export function defaultScene(): Scene {
  const layers: LayerState[] = []
  for (let i = 0; i < LAYER_COUNT; i++) layers.push(makeLayer('', i < 3 ? 'A' : 'B'))
  layers[0] = makeLayer('tunnel', 'A')
  layers[0].p[3] = P(0.6)
  layers[0].hue = P(0.62)
  layers[1] = makeLayer('bars', 'A')
  layers[1].blend = 'screen'
  layers[1].opacity = 0.8
  layers[1].hue = P(0.02)
  layers[3] = makeLayer('blocks', 'B')
  layers[3].hue = P(0.0)
  layers[4] = makeLayer('scope', 'B')
  layers[4].blend = 'add'
  layers[4].hue = P(0.45)
  return { layers, fx: defaultFx() }
}

export function defaultShow(): ShowState {
  return {
    scene: defaultScene(), crossfade: 0, master: 1, blackout: false, freeze: false, bpm: 120, autoBpm: true,
    lfo: [{ shape: 'sine', beats: 4 }, { shape: 'saw', beats: 1 }], selected: 0,
    clips: Array.from({ length: CLIP_COUNT }, (_, i) => ({ name: `Clip ${i + 1}`, scene: null, thumb: null })),
    transition: 0, outScale: 1, quantize: 0, autopilot: { on: false, bars: 8, mode: 'random' }
  }
}

const KEY = 'vj3d.show.v1'

export function saveShow(s: ShowState) {
  try { localStorage.setItem(KEY, JSON.stringify(s)) } catch { /* quota: ignore */ }
}

/** Fill in fields missing from older or hand-edited saves. */
export function normalizeShow(raw: any): ShowState {
  const d = defaultShow()
  const s: ShowState = { ...d, ...raw }
  s.scene = normalizeScene(raw?.scene ?? d.scene)
  s.lfo = (raw?.lfo?.length === 2 ? raw.lfo : d.lfo) as ShowState['lfo']
  s.clips = d.clips.map((c, i) => {
    const r = raw?.clips?.[i]
    return r ? { name: r.name ?? c.name, scene: r.scene ? normalizeScene(r.scene) : null, thumb: r.thumb ?? null, xf: r.xf } : c
  })
  s.autopilot = { ...d.autopilot, ...(raw?.autopilot ?? {}) }
  s.freeze = false
  s.blackout = false
  return s
}

export function normalizeScene(raw: any): Scene {
  const layers: LayerState[] = []
  for (let i = 0; i < LAYER_COUNT; i++) {
    const base = makeLayer('', i < 3 ? 'A' : 'B')
    const r = raw?.layers?.[i]
    layers.push(r ? { ...base, ...r, p: (r.p?.length === 4 ? r.p : base.p), lpix: r.lpix ?? base.lpix, lrgb: r.lrgb ?? base.lrgb, vid: { ...base.vid, ...(r.vid ?? {}) }, auto: { ...base.auto, ...(r.auto ?? {}) }, off: { ...base.off, ...(r.off ?? {}) }, rx: r.rx ?? base.rx, ry: r.ry ?? base.ry } : base)
  }
  return { layers, fx: { ...defaultFx(), ...(raw?.fx ?? {}) } }
}

export function loadShow(): ShowState | null {
  try {
    const raw = localStorage.getItem(KEY)
    return raw ? normalizeShow(JSON.parse(raw)) : null
  } catch { return null }
}

export const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))

/** Interpolate every number in b toward a target (used for clip transitions). */
export function lerpInto(cur: any, from: any, to: any, k: number) {
  for (const key of Object.keys(to)) {
    const t = to[key], f = from?.[key]
    if (typeof t === 'number' && typeof f === 'number') cur[key] = f + (t - f) * k
    else if (t && typeof t === 'object' && cur[key] && typeof cur[key] === 'object') lerpInto(cur[key], f, t, k)
  }
}

export interface ModInputs {
  level: number; bass: number; mid: number; high: number; beat: number; lfo1: number; lfo2: number; random: number
  kick: number; snare: number; hat: number; pan: number; width: number; bright: number
  /** stem descriptors: 's1.level', 's2.hit'… */
  [stem: string]: number
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

export function resolve(p: Param, m: ModInputs, wrap = false) {
  const src = p.mod.src === 'none' ? 0 : (m as any)[p.mod.src] ?? 0
  const v = p.v + p.mod.amt * src
  return wrap ? v - Math.floor(v) : clamp01(v)
}

export function buildFrame(
  show: ShowState, m: ModInputs, clock: Clock, t: number, layerTimes: number[],
  audio: { level: number; bass: number; mid: number; high: number } & StereoIn, fft: Uint8Array, ignoreSolo = false,
  vids: { t: number; r: number }[] = [], stage: Uint8Array = new Uint8Array(256)
): Frame {
  const { scene } = show
  // solo is a cue for the control-room preview: the output frame ignores it
  const anySolo = !ignoreSolo && scene.layers.some((l) => l.solo && l.gen)
  const xf = show.crossfade
  const wA = Math.min(1, 2 * (1 - xf))
  const wB = Math.min(1, 2 * xf)
  // one-click animation: a tempo-synced wave per layer, shaped by the chosen style
  const wave = (l: LayerState, i: number, k: number) => {
    const a = l.auto
    const x = clock.beats / Math.max(0.25, a.beats) + i * 0.173 + k * 0.31
    if (a.style === 'linear') { const f = x - Math.floor(x); return 1 - 4 * Math.abs(f - 0.5) }
    if (a.style === 'random') {
      const n = Math.floor(x), f = x - n, h = (q: number) => { const v = Math.sin((q + k * 17.1 + i * 5.3) * 12.9898) * 43758.5453; return (v - Math.floor(v)) * 2 - 1 }
      const sm = f * f * (3 - 2 * f); return h(n) + (h(n + 1) - h(n)) * sm
    }
    if (a.style === 'sound') return Math.sin(x * Math.PI * 2) * (0.3 + 1.4 * audio.bass)
    return Math.sin(x * Math.PI * 2)
  }
  const layers = scene.layers.map((l, i) => {
    const au = l.auto?.on ? l.auto : NO_AUTO
    const cyc = clock.beats / Math.max(0.25, au.beats)
    const on = !!l.gen && !l.mute && (!anySolo || l.solo)
    const imgOn = !l.off?.img, keyOn = !l.off?.key, lfxOn = !l.off?.lfx
    // a cued (solo) layer is shown at full strength whatever the crossfader, like a DJ cue
    const gw = (anySolo && l.solo ? 1 : l.group === 'A' ? wA : wB) * (l.strobe && !l.off?.lfx ? (clock.phase < 0.5 ? 1 : 0) : 1)
    return {
      on,
      gen: l.gen,
      mediaId: l.mediaId,
      text: l.text,
      code: l.gen === 'code' ? l.code : l.gen === 'isf' ? l.isf : '',
      time: layerTimes[i],
      opacity: on ? l.opacity * gw : 0,
      alpha: on ? l.opacity : 0,
      blend: Math.max(0, BLEND_MODES.indexOf(l.blend)),
      group: l.group === 'A' ? 0 : 1,
      p: l.p.map((p) => resolve(p, m)) as [number, number, number, number],
      hue: (resolve(l.hue, m, true) + au.color * cyc) % 1,
      sat: l.sat,
      scale: Math.pow(2, (resolve(l.scale, m) - 0.5) * 4) * (au.scale ? 1 + 0.45 * au.scale * wave(l, i, 1) : 1),
      rot: (resolve(l.rot, m) - 0.5) * Math.PI * 2 + au.rot * cyc * Math.PI * 2,
      x: (l.x - 0.5) * 2 + (au.move ? 0.6 * au.move * wave(l, i, 2) : 0),
      y: (l.y - 0.5) * 2 + (au.move ? 0.4 * au.move * wave(l, i, 3.7) : 0),
      mirror: l.mirror,
      invert: l.invert ? 1 : 0,
      seed: (i + 1) * 0.137,
      lfx: [lfxOn ? resolve(l.lpix, m) : 0, lfxOn ? resolve(l.lrgb, m) : 0, keyOn ? l.key : 0, 0] as [number, number, number, number],
      img: [imgOn ? l.bright : 0.5, imgOn ? l.contrast : 0.5, imgOn ? l.blur : 0, keyOn ? l.ctol : 0] as [number, number, number, number],
      tint: (imgOn ? [l.tint[0], l.tint[1], l.tint[2], 0] : [1, 1, 1, 0]) as [number, number, number, number],
      ckey: [l.ckey[0], l.ckey[1], l.ckey[2], 0] as [number, number, number, number],
      r3: [
        (resolve(l.rx ?? P(0.5), m) - 0.5) * Math.PI * 2 + (au.spin ? 0.9 * au.spin * wave(l, i, 4) : 0),
        (resolve(l.ry ?? P(0.5), m) - 0.5) * Math.PI * 2 + (au.spin ? 0.9 * au.spin * wave(l, i, 5.3) : 0),
        6 - 5.2 * (l.fov ?? 0.5), 0] as [number, number, number, number],
      vt: vids[i]?.t ?? -1,
      vr: vids[i]?.r ?? 1
    }
  })
  const fx = scene.fx
  const flash = fx.strobe ? ((clock.beats / fx.strobeDiv) % 1 < 0.15 ? 1 : 0) : 0
  return {
    t,
    beatPhase: clock.phase,
    layers,
    fx: {
      feedback: resolve(fx.feedback, m), fbZoom: fx.fbZoom, fbRot: fx.fbRot, kaleido: resolve(fx.kaleido, m),
      rgb: resolve(fx.rgb, m), pixel: resolve(fx.pixel, m), glitch: resolve(fx.glitch, m), hueShift: resolve(fx.hueShift, m, true),
      bright: fx.bright, contrast: fx.contrast, saturation: fx.saturation, posterize: fx.posterize,
      invert: fx.invert ? 1 : 0, mirror: fx.mirror, vignette: fx.vignette, flash
    },
    crossfade: xf,
    master: show.master,
    blackout: show.blackout,
    freeze: show.freeze,
    audio: {
      level: audio.level, bass: audio.bass, mid: audio.mid, high: audio.high, beat: m.beat,
      kick: audio.kick, snare: audio.snare, hat: audio.hat, pan: audio.pan, width: audio.width, bright: audio.bright, corr: audio.corr
    },
    fft,
    stage
  }
}

/** Layer clock speed multiplier from the 0..1 speed knob (0.5 = 1x, 1 = 4x). */
export const speedRate = (s: number) => 4 * s * s

// ---------------------------------------------------------------- random looks
const BACKGROUNDS = ['tunnel', 'plasma', 'smoke', 'grid', 'julia', 'cubes', 'voronoi', 'stars', 'terrain', 'construct', 'gradient']
const OVERLAYS = ['bars', 'scope', 'rings', 'shapes', 'stripes', 'blobs', 'blocks', 'particles', 'torus', 'voronoi', 'stars']
const pick = <T>(a: readonly T[]) => a[Math.floor(Math.random() * a.length)]
const MOD_PICKS: Mod['src'][] = ['bass', 'beat', 'lfo1', 'lfo2', 'mid', 'high', 'level', 'kick', 'width', 'pan']

/** Give a layer a random generator, palette and a couple of audio/beat modulations. */
export function randomizeLayer(l: LayerState, pool: string[] = [...BACKGROUNDS, ...OVERLAYS]) {
  setGenerator(l, pick(pool))
  l.p.forEach((p) => { p.v = Math.min(1, Math.max(0, p.v + (Math.random() - 0.5) * 0.5)) })
  const nMods = 1 + Math.floor(Math.random() * 2)
  for (let k = 0; k < nMods; k++) {
    const p = l.p[Math.floor(Math.random() * 4)]
    p.mod = { src: pick(MOD_PICKS), amt: (0.2 + Math.random() * 0.4) * (Math.random() < 0.8 ? 1 : -1) }
  }
  l.hue = P(Math.random(), Math.random() < 0.3 ? 'lfo1' : 'none', Math.random() < 0.3 ? 0.2 : 0)
  l.sat = 0.6 + Math.random() * 0.4
  l.speed = 0.35 + Math.random() * 0.35
  l.scale = P(0.5)
  l.rot = P(0.5, Math.random() < 0.2 ? 'lfo2' : 'none', Math.random() < 0.2 ? 0.15 : 0)
  l.mirror = Math.random() < 0.15 ? 1 : 0
  l.invert = false
  l.mute = false
  l.solo = false
  l.lpix = P(0)
  l.lrgb = P(0)
  l.key = 0
  l.strobe = false
}

/** Build a fresh look on the layers of one group, leaving media/text/webcam layers untouched. */
export function randomizeScene(scene: Scene, group: 'A' | 'B') {
  const free = scene.layers.map((l, i) => ({ l, i })).filter(({ l }) => l.group === group && !['media', 'webcam', 'text'].includes(l.gen))
  if (!free.length) return
  const used = 1 + Math.floor(Math.random() * Math.min(3, free.length))
  free.forEach(({ l }, k) => {
    if (k >= used) { l.opacity = 0; l.gen = ''; return }
    randomizeLayer(l, k === 0 ? BACKGROUNDS : OVERLAYS)
    l.opacity = k === 0 ? 1 : 0.6 + Math.random() * 0.4
    l.blend = k === 0 ? 'normal' : pick(['add', 'screen', 'screen', 'lighten', 'difference'] as const)
  })
  const fx = scene.fx
  fx.feedback = P(Math.random() < 0.4 ? 0.3 + Math.random() * 0.5 : 0)
  fx.kaleido = P(Math.random() < 0.25 ? Math.random() * 0.6 : 0)
  fx.rgb = P(0, 'beat', Math.random() < 0.3 ? 0.4 : 0)
  fx.glitch = P(0, 'beat', Math.random() < 0.15 ? 0.5 : 0)
  fx.pixel = P(0)
  fx.hueShift = P(0, Math.random() < 0.2 ? 'lfo1' : 'none', 0.3)
}
