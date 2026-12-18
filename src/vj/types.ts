// Shared types between the control room and the output window.

export const LAYER_COUNT = 6
export const CLIP_COUNT = 16

export type BlendMode = 'normal' | 'add' | 'screen' | 'multiply' | 'difference' | 'overlay' | 'lighten' | 'darken'
export const BLEND_MODES: BlendMode[] = ['normal', 'add', 'screen', 'multiply', 'difference', 'overlay', 'lighten', 'darken']

export type ModSource = 'none' | 'level' | 'bass' | 'mid' | 'high' | 'beat' | 'lfo1' | 'lfo2' | 'random'
  | 'kick' | 'snare' | 'hat' | 'pan' | 'width' | 'bright' | StemSource
/** Descriptor of an extra input: stem 1-4 (stems.ts) or Ableton track slot 1-8 (live.ts). */
export type StemSource = `${'s1' | 's2' | 's3' | 's4' | 'l1' | 'l2' | 'l3' | 'l4' | 'l5' | 'l6' | 'l7' | 'l8'}.${'level' | 'bass' | 'mid' | 'high' | 'hit' | 'pan' | 'width'}`
export const MOD_SOURCES: ModSource[] = ['none', 'level', 'bass', 'mid', 'high', 'kick', 'snare', 'hat', 'pan', 'width', 'bright', 'beat', 'lfo1', 'lfo2', 'random']

/** Sound descriptors beyond level/bass/mid/high (all 0..1; pan 0.5 = centre). */
export interface StereoIn { kick: number; snare: number; hat: number; pan: number; width: number; bright: number; corr: number }

export interface Mod {
  src: ModSource
  amt: number // -1..1
}

/** A parameter value with its modulation. */
export interface Param {
  v: number // base value 0..1
  mod: Mod
}

export interface LayerState {
  gen: string // generator id ('' = empty)
  mediaId: string // for media generators
  text: string // for text generator
  code: string // GLSL body for the live-code generator
  isf: string // ISF shader source for the ISF generator
  opacity: number
  blend: BlendMode
  group: 'A' | 'B'
  mute: boolean
  solo: boolean
  speed: number // 0..1 maps to 0..4x
  p: Param[] // 4 generator params
  hue: Param // colour hue
  sat: number
  scale: Param
  rot: Param
  x: number
  y: number
  mirror: number // 0 none · 1-3 fold (h, v, both) · 4-6 flip (h, v, both)
  invert: boolean
  // per-layer effects
  lpix: Param
  lrgb: Param
  key: number // luma key: dark pixels become transparent
  strobe: boolean // layer flashes on the beat
  vid: VideoPlay // playback of a video file (media layers)
  // image controls (Modul8-style), applied in the composite
  bright: number // 0..1, 0.5 neutral
  contrast: number // 0..1, 0.5 neutral
  tint: [number, number, number] // colorize: RGB multipliers 0..1 (1,1,1 = none)
  blur: number // 0..1
  ckey: [number, number, number] // chroma key colour
  ctol: number // chroma key tolerance, 0 = off
  swap: number // transition when the content changes: 0 = cut, n = fade through black over n beats
  // 3D transform (Modul8 TRANSFORM): tilt around X and Y, field of view
  rx: Param // 0.5 = flat
  ry: Param
  fov: number // 0 = flat (parallax) … 1 = strong perspective
  auto: AutoAnim
  /** Section switches (Modul8-style arming): off = the section's settings are kept but bypassed */
  off: { img: boolean; key: boolean; lfx: boolean }
}

/** One-click animation (Modul8 ANIMATION FX): amounts 0..1, all on one tempo-synced cycle. */
export interface AutoAnim {
  move: number
  scale: number
  rot: number
  spin: number // 3D tilt wobble
  color: number
  beats: number // cycle length in beats
  style: 'smooth' | 'linear' | 'random' | 'sound'
  on: boolean // amounts are kept when switched off
}

/** Video playback, Modul8-style: rate, direction, loop mode and in/out points (fractions of the clip). */
export interface VideoPlay {
  rate: number // 0..1, 0.5 = normal speed (maps through speedRate → 0..4×)
  rev: boolean // play backwards
  mode: 'loop' | 'ping' | 'once'
  a: number // in point 0..1
  b: number // out point 0..1
  pause?: boolean // hold the current frame
  bars: number // 0 = free speed · n = stretch the in→out span to n bars of the BPM
}

export interface FxState {
  feedback: Param
  fbZoom: number // 0..1, 0.5 = none
  fbRot: number // 0..1, 0.5 = none
  kaleido: Param // 0 = off
  rgb: Param
  pixel: Param
  glitch: Param
  hueShift: Param
  bright: number // 0..1, 0.5 neutral
  contrast: number
  saturation: number
  posterize: number
  invert: boolean
  mirror: 0 | 1 | 2 | 3
  vignette: number
  strobe: boolean
  strobeDiv: number // beats per flash: 0.25, 0.5, 1, 2
}

export interface LfoState {
  shape: 'sine' | 'tri' | 'saw' | 'square' | 'random'
  beats: number // period in beats
}

export interface Scene {
  layers: LayerState[]
  fx: FxState
}

export interface ClipSlot {
  name: string
  scene: Scene | null
  thumb: string | null // data url
  xf?: number // crossfader position when stored
}

export interface ShowState {
  scene: Scene
  crossfade: number // 0 = A, 1 = B
  master: number
  blackout: boolean
  freeze: boolean
  bpm: number
  autoBpm: boolean
  lfo: [LfoState, LfoState]
  selected: number
  clips: ClipSlot[]
  transition: number // seconds for clip fades
  quantize: number // launch clips on the next 0 (now), 1 (beat) or 4 (bar) beats
  autopilot: { on: boolean; bars: number; mode: 'clips' | 'random' }
  outScale: number // output resolution scale
  masterSpeed?: number // global time multiplier knob (0.5 = 1x)
}

/** Audio analysis snapshot (0..1). */
export interface AudioFrame {
  level: number
  bass: number
  mid: number
  high: number
  beat: number // pulse decaying from 1 at each beat
  fft: Uint8Array // 256 spectrum + 256 waveform
}

/** Fully resolved values for one layer, ready to render. */
export interface LayerFrame {
  on: boolean
  gen: string
  mediaId: string
  text: string
  code: string
  time: number
  opacity: number // effective (after mute/solo/crossfader)
  alpha: number // layer fader alone, used for preview thumbnails
  blend: number
  group: number
  p: [number, number, number, number]
  hue: number
  sat: number
  scale: number
  rot: number
  x: number
  y: number
  mirror: number
  invert: number
  seed: number
  lfx: [number, number, number, number] // pixelate, rgb split, luma key, unused
  img: [number, number, number, number] // brightness, contrast, blur, chroma tolerance
  tint: [number, number, number, number] // colorize r, g, b, unused
  ckey: [number, number, number, number] // chroma key colour, unused
  r3: [number, number, number, number] // rot X, rot Y, camera distance, unused
  vt: number // video playhead in seconds (-1 = let it run)
  vr: number // signed video playback rate
}

export interface FxFrame {
  feedback: number
  fbZoom: number
  fbRot: number
  kaleido: number
  rgb: number
  pixel: number
  glitch: number
  hueShift: number
  bright: number
  contrast: number
  saturation: number
  posterize: number
  invert: number
  mirror: number
  vignette: number
  flash: number
}

/** Everything the renderer needs for one frame. Sent to the output window each tick. */
export interface Frame {
  t: number
  beatPhase: number
  layers: LayerFrame[]
  fx: FxFrame
  crossfade: number
  master: number
  blackout: boolean
  freeze: boolean
  audio: { level: number; bass: number; mid: number; high: number; beat: number } & StereoIn
  fft: Uint8Array
  /** Soundstage: 64 bands × RGBA (energy, pan, width, 255). */
  stage: Uint8Array
}
