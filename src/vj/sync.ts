// Control room <-> output window messaging over BroadcastChannel (same origin, any window).
import type { Frame } from './types'

export type Msg =
  | { type: 'frame'; frame: Frame }
  | { type: 'hello' }
  | { type: 'media-add'; id: string; blob: Blob }
  | { type: 'media-remove'; id: string }
  | { type: 'video-sync'; id: string; time: number }
  | { type: 'output-info'; w: number; h: number; fps: number; fullscreen: boolean; scale: number }
  | { type: 'cmd'; cmd: 'fullscreen' | 'identify' | 'close' }
  | { type: 'scale'; scale: number }

export class Link {
  private ch = new BroadcastChannel('vj3d-link')
  constructor(onMsg: (m: Msg) => void) {
    this.ch.onmessage = (e) => onMsg(e.data as Msg)
  }
  send(m: Msg) { this.ch.postMessage(m) }
  close() { this.ch.close() }
}
