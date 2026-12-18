// Output window: renders the frames streamed by the control room. Meant to sit fullscreen on the projector.
import { Engine } from '../engine'
import { Link, type Msg } from '../sync'
import type { Frame } from '../types'

const canvas = document.getElementById('out') as HTMLCanvasElement
const overlay = document.getElementById('overlay') as HTMLDivElement
const engine = new Engine(canvas)
;(window as any).__vj = { engine }
// GPU reset (driver crash, projector hot-plug): reload; the control room re-sends media on hello.
canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); setTimeout(() => location.reload(), 500) })
engine.warmup()

let scale = 1
let last: Frame | null = null
let lastRecv = 0
let frames = 0
let fps = 0
let fpsT = performance.now()

function resize() {
  engine.setSize(window.innerWidth, window.innerHeight, scale)
}
resize()
window.addEventListener('resize', resize)

const link = new Link((m: Msg) => {
  switch (m.type) {
    case 'frame':
      last = m.frame
      lastRecv = performance.now()
      break
    case 'media-add': engine.addMedia(m.id, m.blob); break
    case 'media-remove': engine.removeMedia(m.id); break
    case 'video-sync': engine.syncVideo(m.id, m.time); break
    case 'scale': scale = m.scale; resize(); break
    case 'cmd':
      if (m.cmd === 'fullscreen') goFullscreen()
      if (m.cmd === 'close') window.close()
      if (m.cmd === 'identify') showOverlay(`OUTPUT — ${window.innerWidth}×${window.innerHeight}${document.fullscreenElement ? ' fullscreen' : ''}`, 2000)
      break
  }
})
link.send({ type: 'hello' })

let overlayTimer = 0
function showOverlay(text: string, ms = 0) {
  overlay.textContent = text
  overlay.style.opacity = '1'
  clearTimeout(overlayTimer)
  if (ms) overlayTimer = window.setTimeout(() => (overlay.style.opacity = '0'), ms)
}

function goFullscreen() {
  if (document.fullscreenElement) return
  document.documentElement.requestFullscreen().catch(() => {
    showOverlay('Click here (or press F) to go fullscreen')
  })
}

document.addEventListener('dblclick', () => {
  if (document.fullscreenElement) document.exitFullscreen()
  else goFullscreen()
})
document.addEventListener('click', () => {
  if (!document.fullscreenElement && overlay.style.opacity === '1' && !overlay.textContent?.startsWith('OUTPUT')) goFullscreen()
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'f' || e.key === 'F') goFullscreen()
  if (e.key === 'Escape' && document.fullscreenElement) document.exitFullscreen()
})
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement) overlay.style.opacity = '0'
})

// hide cursor when idle
let cursorTimer = 0
document.addEventListener('mousemove', () => {
  document.body.style.cursor = 'default'
  clearTimeout(cursorTimer)
  cursorTimer = window.setTimeout(() => (document.body.style.cursor = 'none'), 1500)
})

showOverlay('Waiting for the control room… Double-click or press F for fullscreen')

function loop() {
  requestAnimationFrame(loop)
  const now = performance.now()
  if (last) {
    if (overlay.textContent?.startsWith('Waiting')) showOverlay('Click here to go fullscreen', 20000)
    engine.render(last)
    frames++
  }
  if (now - fpsT > 1000) {
    fps = Math.round((frames * 1000) / (now - fpsT))
    frames = 0
    fpsT = now
    link.send({ type: 'output-info', w: window.innerWidth, h: window.innerHeight, fps, fullscreen: !!document.fullscreenElement, scale })
    // if the control room goes away, keep the last image on the projector (no overlay on stage)
  }
}
loop()

window.addEventListener('beforeunload', () => link.close())
