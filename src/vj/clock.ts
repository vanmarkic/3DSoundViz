// Tempo clock: tap tempo, automatic BPM from audio onsets, beat pulse and LFOs.
import type { LfoState } from './types'

export class Clock {
  bpm = 120
  beats = 0 // total beats elapsed
  autoBpm = true
  private taps: number[] = []
  private onsets: number[] = []
  onBpmChange: ((bpm: number) => void) | null = null

  update(dt: number) {
    this.beats += (dt * this.bpm) / 60
  }

  get phase() { return this.beats - Math.floor(this.beats) }
  /** 1 at each beat, decaying quickly. */
  get pulse() { return Math.exp(-this.phase * 7) }

  setBpm(b: number) {
    this.bpm = Math.max(40, Math.min(220, b))
    this.onBpmChange?.(this.bpm)
  }

  tap(now: number) {
    const t = this.taps
    if (t.length && now - t[t.length - 1] > 2) t.length = 0
    t.push(now)
    if (t.length > 8) t.shift()
    if (t.length >= 2) {
      const iv = (t[t.length - 1] - t[0]) / (t.length - 1)
      this.setBpm(60 / iv)
    }
    this.beats = Math.round(this.beats) // snap phase to the tap
    this.autoBpm = false
  }

  resync() { this.beats = Math.ceil(this.beats) }

  onset(now: number) {
    if (!this.autoBpm) return
    const o = this.onsets
    o.push(now)
    while (o.length && now - o[0] > 10) o.shift()
    if (o.length >= 6) {
      // histogram of inter-onset intervals, folded into 80..160 bpm
      const hist = new Float32Array(81)
      for (let i = 0; i < o.length; i++) {
        for (let j = i + 1; j < o.length && j < i + 6; j++) {
          let bpm = 60 / (o[j] - o[i])
          if (!isFinite(bpm) || bpm <= 0) continue
          while (bpm < 80) bpm *= 2
          while (bpm > 160) bpm /= 2
          const k = Math.round(bpm - 80)
          for (let d = -2; d <= 2; d++) if (k + d >= 0 && k + d <= 80) hist[k + d] += 1 - Math.abs(d) * 0.3
        }
      }
      let best = 0
      for (let k = 1; k <= 80; k++) if (hist[k] > hist[best]) best = k
      const est = best + 80
      if (Math.abs(est - this.bpm) > 1.5) this.setBpm(this.bpm * 0.8 + est * 0.2)
    }
    // nudge phase toward the onset
    let e = this.phase
    if (e > 0.5) e -= 1
    if (Math.abs(e) < 0.25) this.beats -= e * 0.25
  }

  lfo(l: LfoState, seed = 0): number {
    const x = this.beats / Math.max(0.0625, l.beats)
    const f = x - Math.floor(x)
    switch (l.shape) {
      case 'sine': return 0.5 - 0.5 * Math.cos(f * Math.PI * 2)
      case 'tri': return f < 0.5 ? f * 2 : 2 - f * 2
      case 'saw': return f
      case 'square': return f < 0.5 ? 1 : 0
      case 'random': {
        const n = Math.floor(x) + seed * 1000
        const s = Math.sin(n * 12.9898) * 43758.5453
        return s - Math.floor(s)
      }
    }
  }
}
