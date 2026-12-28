// Drives the real app and checks what only the app can do. Usage:
//   node tools/macos/smoke.mjs [path to the packaged executable] [folder for screenshots]
// Without a path it runs the dev build (npm run build && npm run build:shell first).
// Needs playwright-core: npm i --no-save playwright-core
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const require = createRequire(import.meta.url)
let pw
try { pw = require('playwright-core') } catch { pw = require('playwright') }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const fixture = (n) => path.join(root, 'tools/macos/fixtures', n)
const [exe, shots = '/tmp'] = process.argv.slice(2)
const native = process.platform === 'darwin'

let failed = 0
const check = (name, ok, info = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${info}`) }

const launch = (flags) => pw._electron.launch({ executablePath: exe ? path.resolve(exe) : require('electron'), args: [...(exe ? [] : [root]), ...flags] })

// SOFTGL=1 is for CI machines without a GPU: use the first software renderer that gives a WebGL2 context.
const soft = ['--no-sandbox', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader']
const candidates = process.env.SOFTGL
  ? [['--use-angle=gl'], ['--use-angle=metal'], ['--disable-gpu'],
      ['--use-angle=swiftshader-webgl'], ['--use-angle=swiftshader']].map((c) => [...soft, ...c])
  : [[]]
let app, page, gl
const errors = []
for (const flags of candidates) {
  await app?.close().catch(() => {})
  errors.length = 0
  app = await launch(flags).catch((e) => { if (!process.env.SOFTGL) throw e })
  if (!app) { console.log(`renderer ${flags.slice(soft.length).join(' ')}: does not start`); continue }
  page = await app.firstWindow()
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => { if (m.type() === 'error' && !/WebGL context could not/.test(m.text())) console.log('console:', m.text().slice(0, 300)) })
  await page.waitForLoadState()
  gl = await page.evaluate(() => { const g = document.createElement('canvas').getContext('webgl2'); return g && g.getParameter(g.VERSION) })
  if (process.env.SOFTGL) console.log(`renderer ${flags.slice(soft.length).join(' ')}: ${gl ?? 'no WebGL'}`)
  if (gl) break
}
if (!app) throw new Error('the app does not start')
if (gl) {
  await page.waitForFunction(() => window.__vj, null, { timeout: 30000 }).catch(async (e) => {
    console.log('FAIL control room did not start', page.url(), errors)
    await page.screenshot({ path: path.join(shots, 'failed.png') }).catch(() => {})
    await app.close()
    throw e
  })
} else if (!process.env.SOFTGL) check('WebGL is available', false)
else console.log('SKIP everything drawn on screen: this machine cannot create a WebGL context. Only the shell and the .mov bridge are tested.')
check('control room loads from app://', page.url().startsWith('app://vj/'), page.url())
check('origin is secure with IndexedDB and MIDI', await page.evaluate(async () => {
  await new Promise((r, j) => { const q = indexedDB.open('smoke'); q.onsuccess = r; q.onerror = j })
  return isSecureContext && 'requestMIDIAccess' in navigator && (await navigator.requestMIDIAccess().then(() => true, () => false))
}))
check('screens can be listed', await page.evaluate(() => window.getScreenDetails().then((d) => d.screens.length > 0, () => false)))

let out
if (gl) {
;[out] = await Promise.all([app.waitForEvent('window'), page.getByRole('button', { name: /^Open output/ }).click()])
await out.waitForFunction(() => !document.getElementById('overlay').textContent.startsWith('Waiting'), null, { timeout: 30000 })
check('output window receives frames', true)
await page.screenshot({ path: path.join(shots, 'control.png') })
}

// Convert through the bridge, play the result and read pixels at 25% and 75% of the width.
await page.evaluate(() => { const i = document.createElement('input'); i.type = 'file'; i.id = 'smoke'; i.style.display = 'none'; document.body.append(i) })
const convert = async (name) => {
  await page.locator('#smoke').setInputFiles(fixture(name))
  return page.evaluate(async () => {
    const f = document.getElementById('smoke').files[0]
    let ticks = 0
    const t0 = performance.now()
    const r = await window.vjNative.convert(f, 'smoke', () => ticks++)
    const ms = Math.round(performance.now() - t0)
    const blob = r.status === 'converted' ? await (await fetch(r.url)).blob() : f
    if (r.url) {
      await window.vjNative.release(r.url)
      r.released = !(await fetch(r.url)).ok
    }
    const v = document.createElement('video')
    v.muted = true; v.src = URL.createObjectURL(blob)
    const played = await new Promise((ok) => { v.onloadeddata = () => ok(true); v.onerror = () => ok(false); setTimeout(() => ok(false), 10000) })
    let px = null
    if (played) {
      v.currentTime = 0.5
      await new Promise((ok) => { v.onseeked = ok; setTimeout(ok, 5000) })
      const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight
      const g = c.getContext('2d'); g.drawImage(v, 0, 0)
      px = [0.25, 0.75].map((x) => [...g.getImageData(c.width * x, c.height / 2, 1, 1).data])
    }
    return { ...r, ticks, ms, bytes: blob.size, played, w: v.videoWidth, h: v.videoHeight, d: v.duration, px }
  })
}
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 40)

const h264 = await convert('h264.mov')
check('H.264 .mov plays as is', h264.status !== 'converted' && h264.played, JSON.stringify(h264))
const hap = await convert('hap.mov')
check('HAP is reported as unsupported', hap.status === 'unsupported', hap.reason)
if (native) {
  const p = await convert('prores422.mov')
  check('ProRes 422 converts', p.status === 'converted' && p.played && p.w === 640 && p.h === 360 && Math.abs(p.d - 1) < 0.1 && p.ticks > 0 && p.released, JSON.stringify(p))
  check('ProRes 422 colours', !!p.px && near(p.px[0], [255, 0, 0, 255]) && near(p.px[1], [0, 0, 255, 255]))
  const a = await convert('prores4444-alpha.mov')
  check('ProRes 4444 converts', a.status === 'converted' && a.alpha === true, JSON.stringify(a))
  // The result is HEVC. A machine that cannot decode HEVC falls back to ffmpeg.wasm during a real import.
  const hevc = await page.evaluate(() => document.createElement('video').canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') !== '')
  if (hevc) check('ProRes 4444 plays and keeps transparency', !!a.px && a.px[0][3] > 215 && a.px[1][3] < 40, JSON.stringify(a.px))
  else console.log('SKIP ProRes 4444 playback: no HEVC decoder on this machine')
}

// The whole import path, from the media set to the engine. hvc1 proves AVFoundation did it: ffmpeg.wasm writes avc1.
const imported = async (name) => {
  const before = await page.evaluate(() => window.__vj.engine.media.size)
  await page.locator('#mediaset input[type=file]').setInputFiles(fixture(name))
  await page.waitForFunction((n) => { const m = [...window.__vj.engine.media.values()]; return m.length > n && m.at(-1).el.videoWidth > 0 }, before, { timeout: 60000 })
  return page.evaluate(async () => {
    const b = await (await fetch([...window.__vj.engine.media.values()].at(-1).el.src)).arrayBuffer()
    return ['hvc1', 'avc1'].find((c) => new TextDecoder('latin1').decode(b).includes(c)) ?? '?'
  })
}
if (gl) {
const via = await imported('prores4444-alpha.mov').catch((e) => e.message)
check('ProRes 4444 import reaches the engine', via === (native ? 'hvc1' : 'avc1'), via)
const viaHap = await imported('hap.mov').catch((e) => e.message)
check('HAP import falls back to ffmpeg.wasm', viaHap === 'avc1', viaHap)
await page.waitForTimeout(1000)
await page.screenshot({ path: path.join(shots, 'imported.png') })
check('no page errors', errors.length === 0, errors.join(' | '))
await out.close()
}
await page.waitForTimeout(500)
await app.close()
console.log(failed ? `${failed} failed` : gl ? 'all passed' : 'passed, without the WebGL checks')
process.exit(failed ? 1 : 0)
