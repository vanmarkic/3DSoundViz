// Media import: keep what the browser plays, convert the rest (ProRes, HAP, Animation, HEVC… and animated GIF)
// to an H.264 MP4 the engine can seek in. ffmpeg.wasm (about 32 MB) is only fetched when a file needs it.
import type { FFmpeg } from '@ffmpeg/ffmpeg'
import { nativeConvert } from './native'
import coreURL from '@ffmpeg/core?url'
import wasmURL from '@ffmpeg/core/wasm?url'

const MAX_SIDE = 1920
const TYPES: Record<string, string> = { mov: 'video/quicktime', gif: 'image/gif' }

/** The file with a usable type (some systems give .mov no type at all), or null if it is not a video or image. */
export function asMedia(f: File): File | null {
  if (/^(video|image)\//.test(f.type)) return f
  const type = TYPES[f.name.split('.').pop()!.toLowerCase()]
  return type ? new File([f], f.name, { type }) : null
}

export async function needsConversion(f: File): Promise<boolean> {
  if (f.type === 'image/gif') return isAnimatedGif(new Uint8Array(await f.arrayBuffer()))
  return f.type.startsWith('video') && !(await canPlay(f))
}

/** Try the real file: canPlayType says nothing useful about the codec inside a .mov. */
function canPlay(f: File): Promise<boolean> {
  return new Promise((res) => {
    const v = document.createElement('video')
    const url = URL.createObjectURL(f)
    const done = () => {
      clearTimeout(timer)
      const ok = !v.error && v.readyState >= 1 && v.videoWidth > 0 // width 0: only the sound track is readable
      v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url)
      res(ok)
    }
    const timer = setTimeout(done, 8000)
    v.muted = true; v.preload = 'auto'
    v.addEventListener('loadeddata', done, { once: true })
    v.addEventListener('error', done, { once: true })
    v.src = url
  })
}

/** True when the GIF holds at least two frames. */
export function isAnimatedGif(b: Uint8Array): boolean {
  const table = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0)
  let i = 13 + table(b[10]), frames = 0
  while (i < b.length) {
    if (b[i] === 0x2c) { if (++frames > 1) return true; i += 10 + table(b[i + 9]) + 1 } // image + LZW code size
    else if (b[i] === 0x21) i += 2 // extension
    else break // trailer
    while (b[i]) i += b[i] + 1 // data sub-blocks
    i++
  }
  return false
}

/** Convert to a silent H.264 MP4. Progress goes from 0 to 1. Rejects when the file cannot be read or on abort. */
export async function convert(file: File, onProgress?: (p: number) => void, signal?: AbortSignal): Promise<File> {
  const native = await nativeConvert(file, onProgress, signal) // macOS app only
  // HEVC with alpha needs a hardware decoder that some Intel Macs lack: then make a plain H.264 below
  if (native && (await canPlay(native))) return native
  const { FFmpeg } = await import('@ffmpeg/ffmpeg')
  signal?.throwIfAborted()
  const ff: FFmpeg = new FFmpeg() // one per file: ending it is the only way to give its memory back
  const stop = () => ff.terminate()
  signal?.addEventListener('abort', stop)
  try {
    await ff.load({ coreURL, wasmURL })
    // mounted, not copied: large files stay on disk
    await ff.createDir('/in')
    await ff.mount('WORKERFS' as any, { blobs: [{ name: 'src', data: file }] }, '/in')

    let log = ''
    ff.on('log', ({ message }) => { if (log.length < 20000) log += message + '\n' })
    await ff.exec(['-hide_banner', '-i', '/in/src']) // no output: only prints the streams
    const video = log.match(/Stream #.*Video: .*/)?.[0]
    if (!video) throw new Error('no readable video in this file')

    const k = `min(1,${MAX_SIDE}/max(iw,ih))`
    const size = `w='max(2,trunc(iw*${k}/2)*2)':h='max(2,trunc(ih*${k}/2)*2)'` // H.264 needs even sides
    // RGB or transparent sources: transparent becomes black, which the blend modes and luma key treat as empty
    const filter = /yuva|pal8|gbr|rgb|bgr/.test(video)
      ? `scale=${size}:in_color_matrix=bt709,format=gbrap,premultiply=inplace=1,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p`
      : `scale=${size},format=yuv420p`
    const tags = filter.includes('gbrap') ? ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'] : []

    ff.on('progress', ({ progress }) => onProgress?.(Math.max(0, Math.min(1, progress))))
    // short keyframe interval, no B-frames: reverse and scratch seek frame by frame
    const code = await ff.exec(['-i', '/in/src', '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', filter,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-g', '10', '-bf', '0', ...tags, '-movflags', '+faststart', '/out.mp4'])
    if (code !== 0) throw new Error('the conversion failed')
    const data = (await ff.readFile('/out.mp4')) as Uint8Array
    if (!data.length) throw new Error('the conversion gave an empty file')
    return new File([data as BlobPart], file.name.replace(/\.\w+$/, '') + '.mp4', { type: 'video/mp4' })
  } finally {
    signal?.removeEventListener('abort', stop)
    ff.terminate()
  }
}
