// Web MIDI: learn mode binds the next incoming CC/note to the control that was clicked.

export interface MidiTarget {
  set?: (v: number) => void // CC 0..1
  trigger?: () => void // note-on
}

const KEY = 'vj3d.midi.v1'

export class Midi {
  targets = new Map<string, MidiTarget>()
  map: Record<string, string> = {}
  learning: string | null = null
  available = false
  learnMode = false
  onLearned: ((target: string, key: string) => void) | null = null
  onActivity: (() => void) | null = null
  inputs: string[] = []

  constructor() {
    try { this.map = JSON.parse(localStorage.getItem(KEY) || '{}') } catch { this.map = {} }
  }

  async init() {
    if (!('requestMIDIAccess' in navigator)) return false
    try {
      const access = await (navigator as any).requestMIDIAccess()
      const bind = () => {
        this.inputs = []
        access.inputs.forEach((inp: any) => {
          this.inputs.push(inp.name)
          inp.onmidimessage = (e: any) => this.handle(e.data)
        })
      }
      bind()
      access.onstatechange = bind
      this.available = true
      return true
    } catch { return false }
  }

  register(id: string, t: MidiTarget) { this.targets.set(id, t) }

  private save() { localStorage.setItem(KEY, JSON.stringify(this.map)) }

  clear() { this.map = {}; this.save() }

  private handle(d: Uint8Array) {
    const status = d[0] & 0xf0, ch = d[0] & 0x0f
    let key = '', value = 0, isNote = false
    if (status === 0xb0) { key = `cc:${ch}:${d[1]}`; value = d[2] / 127 }
    else if (status === 0x90 && d[2] > 0) { key = `note:${ch}:${d[1]}`; value = d[2] / 127; isNote = true }
    else return
    this.onActivity?.()
    if (this.learning) {
      // one control per MIDI key
      for (const k of Object.keys(this.map)) if (this.map[k] === this.learning) delete this.map[k]
      this.map[key] = this.learning
      this.save()
      this.onLearned?.(this.learning, key)
      this.learning = null
      return
    }
    const id = this.map[key]
    const t = id ? this.targets.get(id) : null
    if (!t) return
    if (isNote) { if (t.trigger) t.trigger(); else t.set?.(1) }
    else t.set?.(value)
  }

  keyFor(id: string) { return Object.keys(this.map).find((k) => this.map[k] === id) ?? null }
}
