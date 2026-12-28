import { contextBridge, ipcRenderer, webUtils } from 'electron'

let n = 0
contextBridge.exposeInMainWorld('vjNative', {
  /** Convert a file from disk with AVFoundation. The caller fetches `url`, then calls `release(url)`. */
  async convert(file: File, onProgress?: (p: number) => void) {
    const p = webUtils.getPathForFile(file)
    if (!p) return { status: 'unsupported', reason: 'not a file on disk' }
    const job = `j${++n}`
    const listen = (_e: unknown, id: string, v: number) => { if (id === job) onProgress?.(v) }
    ipcRenderer.on('media:progress', listen)
    try { return await ipcRenderer.invoke('media:convert', p, job) } finally { ipcRenderer.off('media:progress', listen) }
  },
  release: (url: string) => ipcRenderer.invoke('media:release', url)
})
