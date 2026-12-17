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
  { id: 'text', name: 'Text', cat: 'media', params: ['Size', 'Beat bounce', 'Scroll', 'Wave'], defaults: [0.5, 0.4, 0.0, 0.0] }
]

export const GENERATORS: GenInfo[] = [
  ...SHADER_GENS.map((g) => ({ id: g.id, name: g.name, cat: 'shader' as const, params: g.params, defaults: g.defaults })),
  ...SCENE_GENS.map((g) => ({ id: g.id, name: g.name, cat: '3d' as const, params: g.params, defaults: g.defaults })),
  ...MEDIA_GENS
]

export const genById = (id: string) => GENERATORS.find((g) => g.id === id)
