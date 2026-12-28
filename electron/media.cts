import { spawn } from 'node:child_process'

export type ConvertResult =
  | { status: 'converted'; codec: string; alpha: boolean; url?: string }
  | { status: 'playable'; codec: string }
  | { status: 'unsupported'; reason: string }

/** Run the AVFoundation helper. It prints one JSON object per line: progress, then a final status. */
export function convertWithHelper(helper: string, input: string, output: string, onProgress: (p: number) => void, signal?: AbortSignal): Promise<ConvertResult> {
  return new Promise((resolve) => {
    const child = spawn(helper, [input, output], { stdio: ['ignore', 'pipe', 'pipe'], signal })
    let buf = ''
    let err = ''
    let result: ConvertResult | null = null
    const line = (s: string) => {
      try {
        const m = JSON.parse(s)
        if (typeof m.progress === 'number') onProgress(m.progress)
        else if (m.status) result = m
      } catch { /* not ours */ }
    }
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      buf += d
      const parts = buf.split('\n')
      buf = parts.pop()!
      parts.forEach(line)
    })
    child.stderr.setEncoding('utf8').on('data', (d: string) => { err = (err + d).slice(-2000) })
    child.on('error', (e) => resolve({ status: 'unsupported', reason: e.message }))
    child.on('close', (code) => {
      if (buf) line(buf)
      resolve(code === 0 && result ? result : { status: 'unsupported', reason: err.trim() || `helper exited with ${code}` })
    })
  })
}
