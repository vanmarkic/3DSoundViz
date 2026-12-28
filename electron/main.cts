/**
 * Desktop shell (macOS first). It serves the web build unchanged from a private origin, app://vj/,
 * and adds what a browser cannot do: AVFoundation media conversion, projector fullscreen without a
 * click, no permission bubbles, no background throttling, no display sleep during a set.
 */
import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, net, powerSaveBlocker, protocol, screen, session, shell, systemPreferences } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { convertWithHelper, type ConvertResult } from './media.cjs'

const ORIGIN = 'app://vj'
const DIST = path.join(__dirname, '../dist')
const HELPER = app.isPackaged
  ? path.join(process.resourcesPath, 'vjmedia')
  : path.join(__dirname, '../native/macos/bin/vjmedia')
const MEDIA_DIR = path.join(app.getPath('temp'), `3dsoundviz-${process.pid}`)
const converted = new Map<string, string>()
const jobs = new Map<string, AbortController>()

// A real origin (not file://) so IndexedDB, BroadcastChannel, Web MIDI and module scripts work.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } }
])

let control: BrowserWindow | null = null
const outputs = new Set<BrowserWindow>()

const isOurs = (url: string | undefined) => !!url && (url === ORIGIN || url.startsWith(`${ORIGIN}/`))

function serve() {
  protocol.handle('app', (req) => {
    const url = new URL(req.url)
    if (url.host !== 'vj') return new Response('Not found', { status: 404 })
    const name = decodeURIComponent(url.pathname)
    if (name.startsWith('/__media/')) {
      const file = converted.get(name.slice('/__media/'.length))
      return file ? net.fetch(pathToFileURL(file).toString()) : new Response('Not found', { status: 404 })
    }
    const file = path.normalize(path.join(DIST, name === '/' ? 'index.html' : name))
    if (!file.startsWith(DIST + path.sep) || !existsSync(file)) return new Response('Not found', { status: 404 })
    return net.fetch(pathToFileURL(file).toString())
  })
}

function permissions() {
  const s = session.defaultSession
  s.setPermissionCheckHandler((_wc, _perm, origin) => isOurs(origin))
  s.setPermissionRequestHandler((wc, perm, done, details) => {
    if (!isOurs(wc.getURL())) return done(false)
    if (perm !== 'media' || process.platform !== 'darwin') return done(true)
    const types = (details as { mediaTypes?: ('audio' | 'video')[] }).mediaTypes ?? []
    Promise.all(types.map((t) => systemPreferences.askForMediaAccess(t === 'audio' ? 'microphone' : 'camera')))
      .then((ok) => done(ok.every(Boolean)), () => done(false))
  })
  // "Tab / system audio": capture what the Mac is playing.
  s.setDisplayMediaRequestHandler((_req, done) => {
    desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      .then((src) => (src[0] ? done({ video: src[0], audio: 'loopback' }) : done({})), () => done({}))
  })
}

function setupOutput(win: BrowserWindow) {
  outputs.add(win)
  win.on('closed', () => outputs.delete(win))
  win.webContents.on('did-finish-load', () => {
    const on = screen.getDisplayMatching(win.getBounds())
    if (on.id === screen.getPrimaryDisplay().id) return
    // On a projector go straight to fullscreen. `true` counts as a user gesture; the page's own F / Esc still work.
    win.webContents.executeJavaScript('document.documentElement.requestFullscreen().catch(() => {})', true).catch(() => {})
  })
}

function openControl() {
  const win = new BrowserWindow({
    width: 1600, height: 1000, minWidth: 960, minHeight: 600,
    backgroundColor: '#0b1020', title: '3DSoundViz',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, backgroundThrottling: false }
  })
  control = win
  const wc = win.webContents
  wc.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`${ORIGIN}/output.html`)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          backgroundColor: '#000000', title: '3DSoundViz Output', fullscreenable: true,
          webPreferences: { backgroundThrottling: false }
        }
      }
    }
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  wc.on('did-create-window', (w) => setupOutput(w))
  wc.on('will-navigate', (e) => { if (!isOurs(e.url)) e.preventDefault() })
  win.on('close', (e) => {
    if (!outputs.size) return
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning', buttons: ['Keep playing', 'Stop the show'], defaultId: 0, cancelId: 0,
      message: 'The output is still open.', detail: 'Closing the control room also closes the output.'
    })
    if (choice === 0) e.preventDefault()
  })
  win.on('closed', () => { control = null; for (const w of outputs) w.close() })
  void win.loadURL(`${ORIGIN}/index.html`)
}

function menu() {
  // No Reload and no Cmd+W: either would cut the show by accident.
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'togglefullscreen' }, { role: 'toggleDevTools' }] },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }] }
  ]))
}

function media() {
  ipcMain.handle('media:convert', async (e, input: unknown, job: unknown): Promise<ConvertResult> => {
    if (!isOurs(e.senderFrame?.url) || typeof input !== 'string' || typeof job !== 'string') return { status: 'unsupported', reason: 'bad request' }
    if (!existsSync(HELPER)) return { status: 'unsupported', reason: 'no native helper on this system' }
    mkdirSync(MEDIA_DIR, { recursive: true })
    const id = `${randomUUID()}.mp4`
    const out = path.join(MEDIA_DIR, id)
    const ctl = new AbortController()
    jobs.set(job, ctl)
    const r = await convertWithHelper(HELPER, input, out, (p) => { if (!e.sender.isDestroyed()) e.sender.send('media:progress', job, p) }, ctl.signal)
    jobs.delete(job)
    if (r.status !== 'converted') { rmSync(out, { force: true }); return r }
    converted.set(id, out)
    return { ...r, url: `${ORIGIN}/__media/${id}` }
  })
  ipcMain.handle('media:cancel', (e, job: unknown) => {
    if (isOurs(e.senderFrame?.url) && typeof job === 'string') jobs.get(job)?.abort()
  })
  ipcMain.handle('media:release', (e, url: unknown) => {
    if (!isOurs(e.senderFrame?.url) || typeof url !== 'string') return
    const id = url.split('/').pop()!
    const file = converted.get(id)
    if (file) { converted.delete(id); rmSync(file, { force: true }) }
  })
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => { control?.show(); control?.focus() })
  void app.whenReady().then(() => {
    serve(); permissions(); media(); menu(); openControl()
    powerSaveBlocker.start('prevent-display-sleep')
  })
  app.on('window-all-closed', () => app.quit())
  app.on('will-quit', () => {
    for (const j of jobs.values()) j.abort()
    rmSync(MEDIA_DIR, { recursive: true, force: true })
  })
}
