import { SHADER_GENS } from './shaders'
import { SCENE_GENS } from './scenes'

export type GenCat = 'shader' | '3d' | 'media'

export interface GenInfo {
  id: string
  name: string
  cat: GenCat
  params: [string, string, string, string]
  defaults: [number, number, number, number]
}

export const MEDIA_GENS: GenInfo[] = [
  { id: 'media', name: 'Media (video/image)', cat: 'media', params: ['Zoom', 'Luma key', 'Contrast', 'Bass zoom'], defaults: [0.0, 0.0, 0.5, 0.2] },
  { id: 'webcam', name: 'Webcam', cat: 'media', params: ['Zoom', 'Luma key', 'Contrast', 'Bass zoom'], defaults: [0.0, 0.0, 0.5, 0.2] },
  { id: 'isf', name: 'ISF shader', cat: 'media', params: ['P1', 'P2', 'P3', 'P4'], defaults: [0.5, 0.5, 0.5, 0.5] },
  { id: 'code', name: 'Live GLSL', cat: 'media', params: ['P1', 'P2', 'P3', 'P4'], defaults: [0.5, 0.5, 0.5, 0.5] },
  { id: 'text', name: 'Text', cat: 'media', params: ['Size', 'Beat bounce', 'Scroll', 'Wave'], defaults: [0.5, 0.4, 0.0, 0.0] }
]

export const GENERATORS: GenInfo[] = [
  ...SHADER_GENS.map((g) => ({ id: g.id, name: g.name, cat: 'shader' as const, params: g.params, defaults: g.defaults })),
  ...SCENE_GENS.map((g) => ({ id: g.id, name: g.name, cat: '3d' as const, params: g.params, defaults: g.defaults })),
  ...MEDIA_GENS
]

export const DEFAULT_CODE = `// Live GLSL. Uniforms: uTime, uP (vec4 params), uAudio (level,bass,mid,high),
// uBeat, uHue, uSat, uStereo (pan,width,bright,corr), uHits (kick,snare,hat).
// Helpers: centered(), pal(t), fft(x), wave(x), stage(x) = (energy,pan,width) of band x, noise(p), fbm(p), rot(a).
void main() {
  vec2 p = centered();
  float r = length(p), a = atan(p.y, p.x);
  float v = sin(r * (10.0 + uP.x * 40.0) - uTime * 3.0 + sin(a * 6.0 + uTime) * uP.y * 3.0);
  v = smoothstep(0.0, 0.1 + uP.z * 0.5, v) * (0.6 + uAudio.y);
  gl_FragColor = vec4(pal(r * 0.3 + uBeat * 0.1) * v, 1.0);
}
`

export const genById = (id: string) => GENERATORS.find((g) => g.id === id)
