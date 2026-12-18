// Audio input and analysis: bands with auto-gain, onset detection, spectrum/waveform for shaders,
// and a stereo analysis (per-band pan and width, global balance, brightness, kick/snare/hat hits).
// The input is forced to stereo (mono sources are upmixed to L = R) so pan reads centre on mono.

export const STAGE_BANDS = 64

export type AudioSource = 'none' | 'mic' | 'tab' | 'file'

export class AudioEngine {
  ctx: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private sourceNode: AudioNode | null = null
  private stream: MediaStream | null = null
  private fileEl: HTMLAudioElement | null = null
  private freq = new Uint8Array(1024)
  private timeData = new Uint8Array(2048)
  readonly fft = new Uint8Array(512) // 256 spectrum (log scale) + 256 waveform
  source: AudioSource = 'none'
  gain = 1
  level = 0
  bass = 0
  mid = 0
  high = 0
  private maxB = 0.05
  private maxM = 0.05
  private maxH = 0.05
  private maxL = 0.05
  private bassHist: number[] = []
  private lastOnset = 0
  onOnset: ((time: number) => void) | null = null
  private binMap: Int32Array | null = null

  // ---- stereo analysis ----
  private input: GainNode | null = null
  private aL: AnalyserNode | null = null
  private aR: AnalyserNode | null = null
  private aS: AnalyserNode | null = null
  private fM = new Float32Array(1024)
  private fL = new Float32Array(1024)
  private fR = new Float32Array(1024)
  private fS = new Float32Array(1024)
  private tL = new Float32Array(2048)
  private tR = new Float32Array(2048)
  private stageBins: Int32Array | null = null
  private bandPan = new Float32Array(STAGE_BANDS).fill(0.5)
  private bandWidth = new Float32Array(STAGE_BANDS)
  /** Soundstage texture: one RGBA texel per band (log 30 Hz…16 kHz): R energy, G pan (128 = centre), B width, A 255. */
  readonly stage = new Uint8Array(STAGE_BANDS * 4)
  /** Balance of the whole mix, 0 = left, 0.5 = centre, 1 = right. */
  pan = 0.5
  /** Stereo width, 0 = mono … 1 = very wide or out of phase. */
  width = 0
  /** L/R correlation, 1 = mono, 0 = unrelated, −1 = out of phase. */
  corr = 1
  /** Spectral centroid on a log scale, 0 = dark … 1 = bright. */
  bright = 0
  /** Decaying pulses (1 at each hit) for the low, mid and high bands. */
  kick = 0
  snare = 0
  hat = 0
  /** True when L and R differ (a real stereo signal reaches the analyser). */
  stereo = false
  private monoFrames = 0
  private lastNow = 0
  private hits = [
    { f0: 30, f1: 150, hist: [] as number[], last: 0, min: 0.15, gap: 0.12 },
    { f0: 180, f1: 2500, hist: [] as number[], last: 0, min: 0.1, gap: 0.1 },
    { f0: 6000, f1: 15000, hist: [] as number[], last: 0, min: 0.04, gap: 0.06 }
  ]

  /** The shared AudioContext (created and resumed on first use). */
  context() { return this.ensureCtx() }

  private async ensureCtx() {
    if (!this.ctx) this.ctx = new AudioContext()
    if (this.ctx.state === 'suspended') await this.ctx.resume()
    if (!this.analyser) {
      this.analyser = this.ctx.createAnalyser()
      this.analyser.fftSize = 2048
      this.analyser.smoothingTimeConstant = 0.55
      this.buildBinMap()
      this.buildStereo()
    }
    return this.ctx
  }

  private buildBinMap() {
    // 256 log-spaced bins from 30 Hz to 16 kHz
    const sr = this.ctx!.sampleRate
    const n = this.analyser!.frequencyBinCount
    this.binMap = new Int32Array(257)
    for (let i = 0; i <= 256; i++) {
      const f = 30 * Math.pow(16000 / 30, i / 256)
      this.binMap[i] = Math.min(n - 1, Math.max(0, Math.round((f / (sr / 2)) * n)))
    }
  }

  private buildStereo() {
    const ctx = this.ctx!
    // every source goes through this node; 'explicit' stereo upmixes mono to L = R
    const input = ctx.createGain()
    input.channelCount = 2
    input.channelCountMode = 'explicit'
    input.channelInterpretation = 'speakers'
    input.connect(this.analyser!)
    const split = ctx.createChannelSplitter(2)
    input.connect(split)
    const mk = () => { const a = ctx.createAnalyser(); a.fftSize = 2048; a.smoothingTimeConstant = this.analyser!.smoothingTimeConstant; return a }
    this.aL = mk(); this.aR = mk(); this.aS = mk()
    split.connect(this.aL, 0)
    split.connect(this.aR, 1)
    // side = (L − R) / 2
    const gl = ctx.createGain(); gl.gain.value = 0.5
    const gr = ctx.createGain(); gr.gain.value = -0.5
    split.connect(gl, 0); split.connect(gr, 1)
    gl.connect(this.aS); gr.connect(this.aS)
    this.input = input
    const sr = ctx.sampleRate, n = this.analyser!.frequencyBinCount
    this.stageBins = new Int32Array(STAGE_BANDS + 1)
    for (let i = 0; i <= STAGE_BANDS; i++) {
      const f = 30 * Math.pow(16000 / 30, i / STAGE_BANDS)
      this.stageBins[i] = Math.min(n - 1, Math.max(1, Math.round((f / (sr / 2)) * n)))
    }
  }

  private disconnect() {
    this.sourceNode?.disconnect()
    this.sourceNode = null
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    if (this.fileEl) { this.fileEl.pause(); this.fileEl = null }
  }

  async listInputs(): Promise<MediaDeviceInfo[]> {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices()
      return devs.filter((d) => d.kind === 'audioinput')
    } catch { return [] }
  }

  async useNone() {
    this.disconnect()
    this.source = 'none'
  }

  async useMic(deviceId?: string) {
    const ctx = await this.ensureCtx()
    this.disconnect()
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        channelCount: { ideal: 2 }
      } as MediaTrackConstraints
    })
    this.sourceNode = ctx.createMediaStreamSource(this.stream)
    this.sourceNode.connect(this.input!)
    this.source = 'mic'
  }

  /** Capture audio from a browser tab or the whole system (Chrome: tick "share audio"). */
  async useTab() {
    const ctx = await this.ensureCtx()
    this.disconnect()
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true } as any)
    if (stream.getAudioTracks().length === 0) {
      stream.getTracks().forEach((t) => t.stop())
      throw new Error('No audio shared. Tick "Share audio" in the browser dialog.')
    }
    stream.getVideoTracks().forEach((t) => t.stop())
    this.stream = stream
    this.sourceNode = ctx.createMediaStreamSource(stream)
    this.sourceNode.connect(this.input!)
    this.source = 'tab'
  }

  async useFile(file: File) {
    const ctx = await this.ensureCtx()
    this.disconnect()
    const el = new Audio(URL.createObjectURL(file))
    el.loop = true
    this.fileEl = el
    const node = ctx.createMediaElementSource(el)
    node.connect(this.input!)
    node.connect(ctx.destination)
    this.sourceNode = node
    await el.play()
    this.source = 'file'
    return el
  }

  get fileElement() { return this.fileEl }

  /** Call once per frame. */
  update(now: number) {
    const a = this.analyser
    if (!a || this.source === 'none') {
      this.level *= 0.9; this.bass *= 0.9; this.mid *= 0.9; this.high *= 0.9
      for (let i = 0; i < 256; i++) { this.fft[i] = Math.floor(this.fft[i] * 0.9); this.fft[256 + i] = 128 }
      this.kick *= 0.9; this.snare *= 0.9; this.hat *= 0.9; this.width *= 0.9; this.bright *= 0.9
      this.pan += (0.5 - this.pan) * 0.1
      for (let b = 0; b < STAGE_BANDS; b++) { this.stage[b * 4] = Math.floor(this.stage[b * 4] * 0.9); this.stage[b * 4 + 1] = 128; this.stage[b * 4 + 2] = 0; this.stage[b * 4 + 3] = 255 }
      return
    }
    a.getByteFrequencyData(this.freq)
    a.getByteTimeDomainData(this.timeData)
    const map = this.binMap!
    for (let i = 0; i < 256; i++) {
      let lo = map[i], hi = Math.max(map[i + 1], lo + 1), m = 0
      for (let k = lo; k < hi; k++) m = Math.max(m, this.freq[k])
      this.fft[i] = Math.min(255, m * this.gain)
    }
    for (let i = 0; i < 256; i++) {
      const v = (this.timeData[i * 8] - 128) * this.gain + 128
      this.fft[256 + i] = Math.max(0, Math.min(255, v))
    }
    const sr = this.ctx!.sampleRate
    const n = a.frequencyBinCount
    const bin = (f: number) => Math.min(n - 1, Math.round((f / (sr / 2)) * n))
    const avg = (f0: number, f1: number) => {
      let s = 0; const b0 = bin(f0), b1 = Math.max(bin(f1), b0 + 1)
      for (let k = b0; k < b1; k++) s += this.freq[k]
      return s / (b1 - b0) / 255
    }
    let rms = 0
    for (let i = 0; i < this.timeData.length; i++) { const v = (this.timeData[i] - 128) / 128; rms += v * v }
    rms = Math.sqrt(rms / this.timeData.length)
    const rb = avg(30, 150), rm = avg(150, 2000), rh = avg(2000, 12000)
    // auto gain: track a slowly decaying max per band
    const dec = 0.9995
    this.maxB = Math.max(rb, this.maxB * dec, 0.02)
    this.maxM = Math.max(rm, this.maxM * dec, 0.02)
    this.maxH = Math.max(rh, this.maxH * dec, 0.02)
    this.maxL = Math.max(rms, this.maxL * dec, 0.02)
    const sm = (o: number, v: number) => (v > o ? v : o * 0.85 + v * 0.15)
    const g = this.gain
    this.bass = sm(this.bass, Math.min(1, (rb / this.maxB) ** 2 * g))
    this.mid = sm(this.mid, Math.min(1, (rm / this.maxM) ** 1.5 * g))
    this.high = sm(this.high, Math.min(1, (rh / this.maxH) ** 1.5 * g))
    this.level = sm(this.level, Math.min(1, (rms / this.maxL) * g))

    // onset detection on bass energy
    const h = this.bassHist
    h.push(rb)
    if (h.length > 43) h.shift()
    const mean = h.reduce((x, y) => x + y, 0) / h.length
    const vari = h.reduce((x, y) => x + (y - mean) ** 2, 0) / h.length
    const thr = mean + Math.max(0.02, 1.4 * Math.sqrt(vari))
    if (rb > thr && rb > 0.15 && now - this.lastOnset > 0.28) {
      this.lastOnset = now
      this.onOnset?.(now)
    }
    this.updateStereo(now)
  }

  private updateStereo(now: number) {
    const dt = Math.min(0.1, Math.max(0, now - (this.lastNow || now)))
    this.lastNow = now
    const decay = Math.exp(-dt * 7)
    this.kick *= decay; this.snare *= decay; this.hat *= decay
    const aL = this.aL, aR = this.aR, aS = this.aS, map = this.stageBins
    if (!aL || !aR || !aS || !map) return
    this.analyser!.getFloatFrequencyData(this.fM)
    aL.getFloatFrequencyData(this.fL)
    aR.getFloatFrequencyData(this.fR)
    aS.getFloatFrequencyData(this.fS)
    const pw = (db: number) => (db > -160 ? Math.pow(10, db / 10) : 0)
    let wSum = 0, panSum = 0, widthSum = 0, cSum = 0
    const g = this.gain
    for (let b = 0; b < STAGE_BANDS; b++) {
      const lo = map[b], hi = Math.max(map[b + 1], lo + 1)
      let eL = 0, eR = 0, eM = 0, eS = 0, byte = 0
      for (let k = lo; k < hi; k++) {
        eL += pw(this.fL[k]); eR += pw(this.fR[k]); eM += pw(this.fM[k]); eS += pw(this.fS[k])
        byte = Math.max(byte, this.freq[k])
      }
      const energy = Math.min(1, (byte / 255) * g)
      // only trust pan/width where there is signal; otherwise drift back to centre / narrow
      const k = energy > 0.08 ? 0.35 : 0.05
      const pan = eL + eR > 1e-12 ? 0.5 + 0.5 * (eR - eL) / (eR + eL) : 0.5
      // width = side energy beyond what panning alone explains: a hard-panned mono source has
      // S = M (ratio 1) but is a point, so subtract the ratio a point source at this pan would give
      let width = 0
      if (eM > 1e-12 && eL + eR > 1e-12) {
        const al = Math.sqrt(eL), ar = Math.sqrt(eR)
        const r0 = ((al - ar) / (al + ar)) ** 2
        width = Math.max(0, Math.min(1, eS / eM - r0))
      }
      this.bandPan[b] += ((energy > 0.08 ? pan : 0.5) - this.bandPan[b]) * k
      this.bandWidth[b] += ((energy > 0.08 ? width : 0) - this.bandWidth[b]) * k
      const o = b * 4
      this.stage[o] = Math.round(energy * 255)
      this.stage[o + 1] = Math.round(this.bandPan[b] * 255)
      this.stage[o + 2] = Math.round(this.bandWidth[b] * 255)
      this.stage[o + 3] = 255
      const w = energy * energy
      wSum += w; panSum += w * this.bandPan[b]; widthSum += w * this.bandWidth[b]; cSum += w * b
    }
    const sm = (o: number, v: number, a = 0.15) => o + (v - o) * a
    if (wSum > 1e-4) {
      this.pan = sm(this.pan, panSum / wSum)
      this.width = sm(this.width, Math.min(1, (widthSum / wSum) * 1.6))
      // centroid over log bands, stretched so typical music spans most of 0..1
      const c = cSum / wSum / (STAGE_BANDS - 1)
      this.bright = sm(this.bright, Math.max(0, Math.min(1, (c - 0.2) / 0.5)))
    } else {
      this.pan = sm(this.pan, 0.5, 0.05); this.width *= 0.95; this.bright *= 0.95
    }
    // L/R correlation from the waveforms
    aL.getFloatTimeDomainData(this.tL)
    aR.getFloatTimeDomainData(this.tR)
    let lr = 0, ll = 0, rr = 0, diff = 0
    for (let i = 0; i < this.tL.length; i++) {
      const l = this.tL[i], r = this.tR[i]
      lr += l * r; ll += l * l; rr += r * r; diff += Math.abs(l - r)
    }
    if (ll > 1e-6 && rr > 1e-6) this.corr = sm(this.corr, lr / Math.sqrt(ll * rr), 0.2)
    // mono detection: identical channels for ~1 s
    const loud = ll + rr > 1e-4
    if (loud) this.monoFrames = diff < 1e-3 * this.tL.length ? this.monoFrames + 1 : 0
    this.stereo = this.monoFrames < 60
    // per-band hits
    const n = this.analyser!.frequencyBinCount, sr = this.ctx!.sampleRate
    const bin = (f: number) => Math.min(n - 1, Math.round((f / (sr / 2)) * n))
    this.hits.forEach((h, i) => {
      const b0 = bin(h.f0), b1 = Math.max(bin(h.f1), b0 + 1)
      let s = 0
      for (let k = b0; k < b1; k++) s += this.freq[k]
      const e = s / (b1 - b0) / 255
      h.hist.push(e)
      if (h.hist.length > 43) h.hist.shift()
      const mean = h.hist.reduce((x, y) => x + y, 0) / h.hist.length
      const vari = h.hist.reduce((x, y) => x + (y - mean) ** 2, 0) / h.hist.length
      const thr = mean + Math.max(0.015, 1.3 * Math.sqrt(vari))
      if (e > thr && e > h.min && now - h.last > h.gap) {
        h.last = now
        if (i === 0) this.kick = 1; else if (i === 1) this.snare = 1; else this.hat = 1
      }
    })
  }
}
