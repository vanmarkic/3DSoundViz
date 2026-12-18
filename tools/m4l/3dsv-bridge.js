// 3DSoundViz bridge (Node for Max, inside the "3DSV Send" Max for Live device).
// Each device instance receives its track's analysis from Max ("frame" + 7 numbers, "name" + words).
// The first instance to start becomes the leader: it serves ws://127.0.0.1:7401 to the browser and
// listens on UDP 127.0.0.1:7400 for the other instances, which forward their frames there.
// If the leader goes away, another instance takes over within ~2 s. No npm dependencies.
// Also runs outside Max for a test: `node 3dsv-bridge.js --demo` sends a fake track.
const http = require('http')
const crypto = require('crypto')
const dgram = require('dgram')

let max = null
try { max = require('max-api') } catch { /* outside Max */ }

const WS_PORT = 7401, UDP_PORT = 7400, HOST = '127.0.0.1'
const id = crypto.randomBytes(4).toString('hex')
let name = 'Track'
let lastAsk = 0
let leader = false
let server = null
let udpIn = null
const udpOut = dgram.createSocket('udp4')
const clients = new Set()

function status(s) {
  if (max) max.outlet('status', s)
  else console.log('[3dsv]', s)
}

function frameOf(text) {
  const p = Buffer.from(text)
  const n = p.length
  const head = n < 126 ? Buffer.from([0x81, n]) : Buffer.from([0x81, 126, n >> 8, n & 255])
  return Buffer.concat([head, p])
}

function broadcast(text) {
  if (!clients.size) return
  const f = frameOf(text)
  for (const s of clients) { try { s.write(f) } catch { clients.delete(s) } }
}

function tryLead() {
  if (leader || server) return
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' })
    res.end('3DSoundViz bridge: open the app and turn on "Ableton (Max for Live)".')
  })
  srv.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key']
    if (!key) { sock.destroy(); return }
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`)
    sock.setNoDelay(true)
    clients.add(sock)
    const drop = () => { clients.delete(sock); status(`bridge on ws://${HOST}:${WS_PORT} · ${clients.size} app(s)`) }
    sock.on('close', drop)
    sock.on('error', drop)
    sock.on('data', (d) => { if ((d[0] & 0x0f) === 0x8) { sock.end(); drop() } }) // close frame; other client frames ignored
    status(`bridge on ws://${HOST}:${WS_PORT} · ${clients.size} app(s)`)
  })
  srv.once('error', () => { server = null }) // port taken: stay a follower
  server = srv
  srv.listen(WS_PORT, HOST, () => {
    leader = true
    udpIn = dgram.createSocket('udp4')
    udpIn.on('message', (m) => broadcast(m.toString()))
    udpIn.on('error', () => {})
    udpIn.bind(UDP_PORT, HOST)
    status(`bridge on ws://${HOST}:${WS_PORT} · ${clients.size} app(s)`)
  })
}

function send(v) {
  const msg = JSON.stringify({ id, name, v })
  if (name === 'Track' && max && Date.now() - lastAsk > 3000) { lastAsk = Date.now(); max.outlet('ready') } // still no name: ask again
  if (leader) broadcast(msg)
  else udpOut.send(msg, UDP_PORT, HOST, () => {})
}

tryLead()
setInterval(() => { if (!leader) { tryLead(); if (!leader) status('sending to the bridge of another track') } }, 2000)

if (max) {
  max.addHandler('frame', (...v) => send(v.map((x) => Math.round(Number(x) * 1e5) / 1e5)))
  max.addHandler('name', (...w) => { name = w.join(' ').replace(/^"|"$/g, '') || 'Track' })
  // the device reads the track name when it loads, usually before Node is up: ask again once running
  for (const ms of [200, 1500, 5000]) setTimeout(() => max.outlet('ready'), ms)
} else if (process.argv.includes('--demo')) {
  name = process.argv[process.argv.indexOf('--demo') + 1] || 'Demo'
  let t = 0
  setInterval(() => {
    t += 1 / 30
    const kick = Math.exp(-((t * 2) % 1) * 8)
    const pan = (Math.sin(t * 0.5) + 1) / 2
    const lo = 0.3 * kick, mi = 0.1 + 0.05 * Math.sin(t * 3), hi = 0.05 * Math.random()
    send([lo * (1 - pan), lo * pan, mi * (1 - pan), mi * pan, hi * (1 - pan), hi * pan, 0.02])
  }, 33)
}
