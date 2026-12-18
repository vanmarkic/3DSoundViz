// Ableton Live tracks over the 3DSV Send Max for Live device (tools/m4l): each device analyses its track
// inside Live and the bridge forwards { id, name, v: [lowL, lowR, midL, midR, highL, highR, side] } (RMS)
// to ws://127.0.0.1:7401. Here each track gets a slot (L1…L8, kept by track name) with the same
// descriptors as a stem: level, bass, mid, high, hit, pan, width.

import { STEM_FEATS, type StemFeat } from './stems'

export const LIVE_SLOTS = 8
export const LIVE_URL = 'ws://127.0.0.1:7401'
const KEY = 'vj3d.live.v1'

export interface LiveTrack {
  name: string
  v: Record<StemFeat, number>
  raw: number[]
  seen: number
  max: { level: number; bass: number; mid: number; high: number }
  hist: number[]
  lastHit: number
}

export class LiveLink {
  on = false
  status = 'off'
  /** slot index → track (by name) */
  slots: (LiveTrack | null)[] = Array(LIVE_SLOTS).fill(null)
  private names: string[] = []
  /** device id → displayed name (unique) */
  private idName = new Map<string, string>()
  private ws: WebSocket | null = null
  private retry = 0
  private lastNow = 0

  constructor() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || '{}')
      this.names = Array.isArray(s.names) ? s.names : []
      this.on = !!s.on
    } catch { /* ignore */ }
    this.names.forEach((n, i) => { if (n && i < LIVE_SLOTS) this.slots[i] = this.blank(n) })
    if (this.on) this.connect()
  }

  private save() {
    try { localStorage.setItem(KEY, JSON.stringify({ on: this.on, names: this.names })) } catch { /* ignore */ }
  }

  private blank(name: string): LiveTrack {
    return { name, v: { level: 0, bass: 0, mid: 0, high: 0, hit: 0, pan: 0.5, width: 0 }, raw: [], seen: 0,
      max: { level: 0.02, bass: 0.02, mid: 0.02, high: 0.02 }, hist: [], lastHit: 0 }
  }

  setOn(on: boolean) {
    this.on = on
    this.save()
    if (on) this.connect()
    else { this.ws?.close(); this.ws = null; this.status = 'off' }
  }

  /** Forget the track → slot assignment (slots fill again in order of arrival). */
  clearSlots() {
    this.names = []
    this.idName.clear()
    this.slots = Array(LIVE_SLOTS).fill(null)
    this.save()
  }

  private connect() {
    if (this.ws || !this.on) return
    this.status = 'connecting…'
    let ws: WebSocket
    try { ws = new WebSocket(LIVE_URL) } catch { this.status = 'cannot open a connection'; this.later(); return }
    this.ws = ws
    ws.onopen = () => { this.status = 'connected'; this.retry = 0 }
    ws.onmessage = (e) => this.onMsg(e.data)
    ws.onclose = () => {
      this.ws = null
      if (!this.on) return
      this.status = 'no bridge: put “3DSV Send” on a track in Live'
      this.later()
    }
    ws.onerror = () => { /* onclose follows */ }
  }

  private later() {
    this.retry = Math.min(this.retry + 1, 5)
    setTimeout(() => this.connect(), 1000 * this.retry)
  }

  private onMsg(data: unknown) {
    if (typeof data !== 'string') return
    let m: { id?: string; name?: string; v?: number[] }
    try { m = JSON.parse(data) } catch { return }
    if (!m || !Array.isArray(m.v) || m.v.length < 7) return
    // one device = one id; tracks with the same (or no) name stay separate
    const dev = String(m.id || '')
    let name = this.idName.get(dev)
    if (!name) {
      const base = String(m.name || 'Track').slice(0, 32)
      const taken = new Set(this.idName.values())
      name = base; let k = 2
      while (taken.has(name)) name = `${base} ${k++}`
      this.idName.set(dev, name)
    } else if (m.name && m.name !== 'Track' && !name.startsWith(String(m.name))) {
      // the track got its name (or was renamed): move this device to the new name
      const base = String(m.name).slice(0, 32)
      const taken = new Set([...this.idName.entries()].filter(([d]) => d !== dev).map(([, n]) => n))
      let nn = base, k = 2
      while (taken.has(nn)) nn = `${base} ${k++}`
      const old = this.names.indexOf(name)
      if (old >= 0 && !this.names.includes(nn)) { this.names[old] = nn; if (this.slots[old]) this.slots[old]!.name = nn; this.save() }
      this.idName.set(dev, nn)
      name = nn
    }
    let i = this.names.indexOf(name)
    if (i < 0) {
      i = this.names.length < LIVE_SLOTS ? this.names.length : this.names.findIndex((n, k) => !this.slots[k] || performance.now() - this.slots[k]!.seen > 10000)
      if (i < 0) return // all slots busy
      this.names[i] = name
      this.slots[i] = this.blank(name)
      this.save()
    }
    const t = this.slots[i] ?? (this.slots[i] = this.blank(name))
    t.raw = m.v.map(Number)
    t.seen = performance.now()
  }

  get trackCount() { return this.slots.filter((t) => t && performance.now() - t.seen < 2000).length }

  update(now: number, gain: number) {
    const dt = Math.min(0.1, Math.max(0, now - (this.lastNow || now)))
    this.lastNow = now
    const fresh = performance.now()
    for (const t of this.slots) {
      if (!t) continue
      const v = t.v
      v.hit *= Math.exp(-dt * 7)
      if (fresh - t.seen > 500 || t.raw.length < 7) {
        v.level *= 0.9; v.bass *= 0.9; v.mid *= 0.9; v.high *= 0.9; v.width *= 0.9; v.pan += (0.5 - v.pan) * 0.1
        continue
      }
      const [lL, lR, mL, mR, hL, hR, S] = t.raw
      const band = (a: number, b: number) => Math.sqrt((a * a + b * b) / 2)
      const raw = {
        bass: band(lL, lR), mid: band(mL, mR), high: band(hL, hR),
        level: Math.sqrt((lL * lL + lR * lR + mL * mL + mR * mR + hL * hL + hR * hR) / 2)
      }
      const sm = (o: number, x: number) => (x > o ? x : o * 0.85 + x * 0.15)
      for (const k of ['level', 'bass', 'mid', 'high'] as const) {
        t.max[k] = Math.max(raw[k], t.max[k] * 0.9995, 0.005)
        v[k] = sm(v[k], Math.min(1, (raw[k] / t.max[k]) ** (k === 'bass' ? 2 : 1.5) * gain))
      }
      // hit: onset on low + mid energy (one value per frame received, ~30/s)
      const e = raw.bass + raw.mid
      const h = t.hist
      h.push(e); if (h.length > 43) h.shift()
      const mean = h.reduce((x, y) => x + y, 0) / h.length
      const sd = Math.sqrt(h.reduce((x, y) => x + (y - mean) ** 2, 0) / h.length)
      if (e > mean + Math.max(0.15 * mean, 1.4 * sd) && e > t.max.bass * 0.3 && now - t.lastHit > 0.1) { t.lastHit = now; v.hit = 1 }
      // stereo: L² + R² = 2(M² + S²) → M² = (L² + R²)/2 − S²
      const eL = lL * lL + mL * mL + hL * hL, eR = lR * lR + mR * mR + hR * hR
      const eS = S * S, eM = Math.max(1e-12, (eL + eR) / 2 - eS)
      if (v.level > 0.05 && eL + eR > 1e-10) {
        const al = Math.sqrt(eL), ar = Math.sqrt(eR)
        const width = Math.max(0, Math.min(1, eS / eM - ((al - ar) / (al + ar)) ** 2))
        v.pan += (0.5 + 0.5 * (eR - eL) / (eR + eL) - v.pan) * 0.2
        v.width += (width - v.width) * 0.2
      }
    }
  }

  /** Modulation inputs: 'l1.level', 'l3.hit'… */
  fill(m: Record<string, number>) {
    this.slots.forEach((t, i) => { for (const f of STEM_FEATS) m[`l${i + 1}.${f}`] = t ? t.v[f] : 0 })
  }
}
