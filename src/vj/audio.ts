// Audio input and analysis: bands with auto-gain, onset detection, spectrum/waveform for shaders.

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

  private async ensureCtx() {
    if (!this.ctx) this.ctx = new AudioContext()
    if (this.ctx.state === 'suspended') await this.ctx.resume()
    if (!this.analyser) {
      this.analyser = this.ctx.createAnalyser()
      this.analyser.fftSize = 2048
      this.analyser.smoothingTimeConstant = 0.55
      this.buildBinMap()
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
        echoCancellation: false, noiseSuppression: false, autoGainControl: false
      }
    })
    this.sourceNode = ctx.createMediaStreamSource(this.stream)
    this.sourceNode.connect(this.analyser!)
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
    this.sourceNode.connect(this.analyser!)
    this.source = 'tab'
  }

  async useFile(file: File) {
    const ctx = await this.ensureCtx()
    this.disconnect()
    const el = new Audio(URL.createObjectURL(file))
    el.loop = true
    this.fileEl = el
    const node = ctx.createMediaElementSource(el)
    node.connect(this.analyser!)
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
  }
}
