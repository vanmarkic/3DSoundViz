// ISF (Interactive Shader Format) support: parse the JSON header and translate a single-pass
// ISF fragment shader into the GLSL our engine runs. Spec: https://github.com/mrRay/ISF_Spec
// Supported: float/long/bool/color/point2D/image/audio/audioFFT inputs, TIME, RENDERSIZE,
// TIMEDELTA, FRAMEINDEX, DATE, IMG_* macros. Not supported: multiple PASSES / PERSISTENT buffers.

export interface IsfInput {
  NAME: string
  TYPE: string
  LABEL?: string
  MIN?: number | number[]
  MAX?: number | number[]
  DEFAULT?: any
  VALUES?: number[]
}

export interface IsfInfo {
  name: string
  credit: string
  description: string
  inputs: IsfInput[]
  /** Up to 4 scalar inputs driven by the layer's P1..P4 faders. */
  mapped: IsfInput[]
  /** The image input fed with the layer below (filters), if any. */
  imageInput: string | null
  glsl: string // translated body, to append after our uniforms
  error: string
}

const SCALAR = new Set(['float', 'long', 'bool'])

export function parseIsf(src: string): IsfInfo {
  const info: IsfInfo = { name: '', credit: '', description: '', inputs: [], mapped: [], imageInput: null, glsl: '', error: '' }
  const m = src.match(/\/\*\s*(\{[\s\S]*?\})\s*\*\//)
  if (!m) { info.error = 'No ISF JSON header (/*{ … }*/) found.'; return info }
  let meta: any
  try { meta = JSON.parse(m[1]) } catch (e: any) { info.error = `ISF header is not valid JSON: ${e.message}`; return info }
  if (Array.isArray(meta.PASSES) && meta.PASSES.length > 1) {
    info.error = 'Multi-pass ISF shaders are not supported yet.'
    return info
  }
  info.name = meta.NAME || ''
  info.credit = meta.CREDIT || ''
  info.description = meta.DESCRIPTION || ''
  info.inputs = Array.isArray(meta.INPUTS) ? meta.INPUTS.filter((i: any) => i && i.NAME && i.TYPE) : []
  info.mapped = info.inputs.filter((i) => SCALAR.has(i.TYPE)).slice(0, 4)
  const img = info.inputs.find((i) => i.TYPE === 'image')
  info.imageInput = img ? img.NAME : null

  let decl = ''
  for (const i of info.inputs) {
    switch (i.TYPE) {
      case 'float': decl += `uniform float ${i.NAME};\n`; break
      case 'long': decl += `uniform int ${i.NAME};\n`; break
      case 'bool': decl += `uniform bool ${i.NAME};\n`; break
      case 'color': decl += `uniform vec4 ${i.NAME};\n`; break
      case 'point2D': decl += `uniform vec2 ${i.NAME};\n`; break
      case 'image': case 'audio': case 'audioFFT': decl += `uniform sampler2D ${i.NAME};\n`; break
      case 'event': decl += `uniform bool ${i.NAME};\n`; break
    }
  }
  const body = src.slice(0, m.index) + src.slice((m.index ?? 0) + m[0].length)
  info.glsl = `${ISF_PRELUDE}${decl}\n${body.replace(/^\s*#version.*$/m, '')}`
  return info
}

const ISF_PRELUDE = /* glsl */ `
uniform float TIME;
uniform float TIMEDELTA;
uniform vec2 RENDERSIZE;
uniform int FRAMEINDEX;
uniform int PASSINDEX;
uniform vec4 DATE;
#define isf_FragNormCoord vUv
#define IMG_NORM_PIXEL(img, uv) texture2D(img, uv)
#define IMG_THIS_NORM_PIXEL(img) texture2D(img, vUv)
#define IMG_PIXEL(img, px) texture2D(img, (px) / RENDERSIZE)
#define IMG_THIS_PIXEL(img) texture2D(img, vUv)
#define IMG_SIZE(img) RENDERSIZE
`

/** Map a 0..1 fader to an ISF input's value range. */
export function isfValue(i: IsfInput, v: number): number | boolean {
  if (i.TYPE === 'bool' || i.TYPE === 'event') return v > 0.5
  const min = typeof i.MIN === 'number' ? i.MIN : 0
  const max = typeof i.MAX === 'number' ? i.MAX : i.TYPE === 'long' && i.VALUES?.length ? i.VALUES.length - 1 : 1
  const x = min + (max - min) * v
  if (i.TYPE === 'long') return i.VALUES?.length ? i.VALUES[Math.round(v * (i.VALUES.length - 1))] : Math.round(x)
  return x
}

/** Inverse: where an ISF default sits on the 0..1 fader. */
export function isfNorm(i: IsfInput): number {
  const d = i.DEFAULT
  if (i.TYPE === 'bool') return d ? 1 : 0
  if (typeof d !== 'number') return 0.5
  if (i.TYPE === 'long' && i.VALUES?.length) return Math.max(0, i.VALUES.indexOf(d)) / Math.max(1, i.VALUES.length - 1)
  const min = typeof i.MIN === 'number' ? i.MIN : 0
  const max = typeof i.MAX === 'number' ? i.MAX : 1
  return max === min ? 0 : Math.max(0, Math.min(1, (d - min) / (max - min)))
}

/** Our own small example ISF generator (MIT, part of this repo). */
export const ISF_EXAMPLE = `/*{
  "DESCRIPTION": "Example ISF generator: audio-reactive concentric hexagons",
  "CREDIT": "3DSoundViz (MIT)",
  "ISFVSN": "2",
  "CATEGORIES": ["Generator"],
  "INPUTS": [
    { "NAME": "rings", "TYPE": "float", "MIN": 2.0, "MAX": 40.0, "DEFAULT": 12.0 },
    { "NAME": "spin", "TYPE": "float", "MIN": -2.0, "MAX": 2.0, "DEFAULT": 0.3 },
    { "NAME": "thickness", "TYPE": "float", "MIN": 0.02, "MAX": 0.5, "DEFAULT": 0.15 },
    { "NAME": "invert", "TYPE": "bool", "DEFAULT": false },
    { "NAME": "tint", "TYPE": "color", "DEFAULT": [1.0, 0.3, 0.1, 1.0] },
    { "NAME": "spectrum", "TYPE": "audioFFT" }
  ]
}*/
void main() {
  vec2 p = (isf_FragNormCoord - 0.5) * vec2(RENDERSIZE.x / RENDERSIZE.y, 1.0);
  float a = TIME * spin;
  p = mat2(cos(a), -sin(a), sin(a), cos(a)) * p;
  vec2 q = abs(p);
  float hex = max(q.x * 0.866 + q.y * 0.5, q.y);
  float f = fract(hex * rings - TIME * 0.5);
  float level = IMG_NORM_PIXEL(spectrum, vec2(hex, 0.5)).r;
  float v = step(1.0 - thickness - level * 0.3, f);
  if (invert) v = 1.0 - v;
  gl_FragColor = vec4(tint.rgb * v, 1.0);
}
`
