// Extra audio inputs ("stems"): up to 4 stereo devices analysed side by side, e.g. Ableton tracks routed
// to one BlackHole 2ch / Loopback device each. Chrome opens at most 2 channels per device, so one stem =
// one stereo virtual device. Each stem gives its own descriptors as modulation sources (s1.level, s2.hit…).

export const STEM_COUNT = 4
export const STEM_FEATS = ['level', 'bass', 'mid', 'high', 'hit', 'pan', 'width'] as const
export type StemFeat = (typeof STEM_FEATS)[number]

export interface StemConf { name: string; deviceId: string; on: boolean }

const KEY = 'vj3d.stems.v1'

export function loadStemConfs(): StemConf[] {
  let saved: StemConf[] = []
  try { saved = JSON.parse(localStorage.getItem(KEY) || '[]') } catch { /* ignore */ }
  return Array.from({ length: STEM_COUNT }, (_, i) => ({
    name: saved[i]?.name || `Stem ${i + 1}`, deviceId: saved[i]?.deviceId || '', on: !!saved[i]?.on
  }))
}

export function saveStemConfs(c: StemConf[]) {
  try { localStorage.setItem(KEY, JSON.stringify(c)) } catch { /* ignore */ }
}

export class Stem {
  status = 'off'
  readonly v: Record<StemFeat, number> = { level: 0, bass: 0, mid: 0, high: 0, hit: 0, pan: 0.5, width: 0 }
  private stream: MediaStream | null = null
  private nodes: AudioNode[] = []
  private aM: AnalyserNode | null = null
  private aL: AnalyserNode | null = null
  private aR: AnalyserNode | null = null
  private aS: AnalyserNode | null = null
  private b = new Uint8Array(1024)
  private fM = new Float32Array(1024)
  private fL = new Float32Array(1024)
  private fR = new Float32Array(1024)
  private fS = new Float32Array(1024)
  private t = new Float32Array(2048)
  private max = { level: 0.05, bass: 0.05, mid: 0.05, high: 0.05 }
  private hist: number[] = []
  private lastHit = 0
  private lastNow = 0

  constructor(public conf: StemConf) {}

  get running() { return !!this.stream }

  async start(ctx: AudioContext) {
    this.stop()
    if (!this.conf.deviceId) { this.status = 'pick an input'; return }
    this.status = 'starting…'
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: { exact: this.conf.deviceId },
          echoCancellation: false, noiseSuppression: false, autoGainControl: false,
          channelCount: { ideal: 2 }
        } as MediaTrackConstraints
      })
      this.stream = stream
      const src = ctx.createMediaStreamSource(stream)
      const input = ctx.createGain()
      input.channelCount = 2; input.channelCountMode = 'explicit'; input.channelInterpretation = 'speakers'
      src.connect(input)
      const mk = () => { const a = ctx.createAnalyser(); a.fftSize = 2048; a.smoothingTimeConstant = 0.55; return a }
      this.aM = mk(); this.aL = mk(); this.aR = mk(); this.aS = mk()
      input.connect(this.aM)
      const split = ctx.createChannelSplitter(2)
      input.connect(split)
      split.connect(this.aL, 0); split.connect(this.aR, 1)
      const gl = ctx.createGain(); gl.gain.value = 0.5
      const gr = ctx.createGain(); gr.gain.value = -0.5
      split.connect(gl, 0); split.connect(gr, 1); gl.connect(this.aS); gr.connect(this.aS)
      this.nodes = [src, input, split, gl, gr]
      const ch = stream.getAudioTracks()[0]?.getSettings().channelCount
      this.status = ch === 1 ? 'on (mono input)' : 'on'
    } catch (e: any) {
      this.status = e?.name === 'NotAllowedError' ? 'microphone permission refused' : `error: ${e?.message || e}`
      this.stop(false)
    }
  }

  stop(resetStatus = true) {
    this.nodes.forEach((n) => n.disconnect())
    this.nodes = []
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    this.aM = this.aL = this.aR = this.aS = null
    if (resetStatus) this.status = 'off'
  }

  update(now: number, sampleRate: number, gain: number) {
    const dt = Math.min(0.1, Math.max(0, now - (this.lastNow || now)))
    this.lastNow = now
    const v = this.v
    v.hit *= Math.exp(-dt * 7)
    const { aM, aL, aR, aS } = this
    if (!aM || !aL || !aR || !aS) {
      v.level *= 0.9; v.bass *= 0.9; v.mid *= 0.9; v.high *= 0.9; v.width *= 0.9; v.pan += (0.5 - v.pan) * 0.1
      return
    }
    aM.getByteFrequencyData(this.b)
    const n = aM.frequencyBinCount
    const bin = (f: number) => Math.min(n - 1, Math.max(1, Math.round((f / (sampleRate / 2)) * n)))
    const avg = (f0: number, f1: number) => {
      let s = 0; const b0 = bin(f0), b1 = Math.max(bin(f1), b0 + 1)
      for (let k = b0; k < b1; k++) s += this.b[k]
      return s / (b1 - b0) / 255
    }
    aM.getFloatTimeDomainData(this.t)
    let rms = 0
    for (let i = 0; i < this.t.length; i++) rms += this.t[i] * this.t[i]
    rms = Math.sqrt(rms / this.t.length)
    const raw = { level: rms, bass: avg(30, 150), mid: avg(150, 2000), high: avg(2000, 12000) }
    const sm = (o: number, x: number) => (x > o ? x : o * 0.85 + x * 0.15)
    for (const k of ['level', 'bass', 'mid', 'high'] as const) {
      this.max[k] = Math.max(raw[k], this.max[k] * 0.9995, 0.02)
      v[k] = sm(v[k], Math.min(1, (raw[k] / this.max[k]) ** (k === 'bass' ? 2 : 1.5) * gain))
    }
    // hit: onset on the energy below 2 kHz
    const e = raw.bass + raw.mid
    const h = this.hist
    h.push(e); if (h.length > 43) h.shift()
    const mean = h.reduce((x, y) => x + y, 0) / h.length
    const sd = Math.sqrt(h.reduce((x, y) => x + (y - mean) ** 2, 0) / h.length)
    if (e > mean + Math.max(0.02, 1.4 * sd) && e > 0.1 && now - this.lastHit > 0.1) { this.lastHit = now; v.hit = 1 }
    // stereo image of the whole stem
    aM.getFloatFrequencyData(this.fM); aL.getFloatFrequencyData(this.fL); aR.getFloatFrequencyData(this.fR); aS.getFloatFrequencyData(this.fS)
    const pw = (db: number) => (db > -160 ? Math.pow(10, db / 10) : 0)
    let eL = 0, eR = 0, eM = 0, eS = 0
    for (let k = bin(30); k < bin(16000); k++) { eL += pw(this.fL[k]); eR += pw(this.fR[k]); eM += pw(this.fM[k]); eS += pw(this.fS[k]) }
    if (v.level > 0.05 && eL + eR > 1e-12 && eM > 1e-12) {
      const pan = 0.5 + 0.5 * (eR - eL) / (eR + eL)
      const al = Math.sqrt(eL), ar = Math.sqrt(eR)
      const width = Math.max(0, Math.min(1, eS / eM - ((al - ar) / (al + ar)) ** 2))
      v.pan += (pan - v.pan) * 0.2
      v.width += (width - v.width) * 0.2
    } else {
      v.pan += (0.5 - v.pan) * 0.05; v.width *= 0.95
    }
  }
}
