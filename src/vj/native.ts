// Bridge to the macOS app (electron/). In a plain browser every call is a no-op.
type Result = { status: 'converted' | 'playable' | 'unsupported'; url?: string; reason?: string }
interface VjNative {
  convert(file: File, onProgress?: (p: number) => void): Promise<Result>
  release(url: string): Promise<void>
}

/**
 * Let AVFoundation turn a video Chromium cannot play (ProRes...) into one it can, keeping transparency.
 * Returns null when there is nothing native to do; the caller then uses its own path.
 */
export async function nativeConvert(file: File, onProgress?: (p: number) => void): Promise<File | null> {
  const api = (window as unknown as { vjNative?: VjNative }).vjNative
  if (!api) return null
  try {
    const r = await api.convert(file, onProgress)
    if (r.status !== 'converted' || !r.url) {
      console.info(`native convert: ${file.name}: ${r.status} ${r.reason ?? ''}`)
      return null
    }
    try {
      const blob = await (await fetch(r.url)).blob()
      return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.mp4', { type: 'video/mp4' })
    } finally { void api.release(r.url) }
  } catch (e) {
    console.warn('native convert failed', e)
    return null
  }
}
