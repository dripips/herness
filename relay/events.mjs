// Opt-in live delivery of committed opaque envelopes. Old clients receive
// wake-ups only. A connection always begins with a durable cursor catch-up.
// A dropped or combined signal never means replaying a command.
import { WebSocket, WebSocketServer } from 'ws'

const READY = '{"type":"ready"}'
const CHANGED = '{"type":"changed"}'
const PING_MS = 25000
const MAX_SOCKETS = 64
const MAX_BACKLOG = 512 * 1024

export function events(auth, allowed, rejected) {
  const hub = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 256, perMessageDeflate: false })
  const subscriptions = new Map()
  let stopped = false

  function upgrade(req, socket, head) {
    socket.on('error', () => socket.destroy())
    function deny(code) {
      socket.end(`HTTP/1.1 ${code} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    const credential = req.headers.authorization
    if (stopped) return deny(503)
    if (!auth.valid(credential)) return deny(rejected() ? 401 : 429)
    if (!allowed()) return deny(429)
    if (req.url !== '/v1/events') return deny(404)
    const inbox = req.headers['x-herness-inbox']
    // No browser cookies or cross-origin JS clients. Only native app requests.
    if (req.method !== 'GET' || req.headers.origin || !/^[a-f0-9]{64}$/.test(inbox)) return deny(400)
    if (subscriptions.size >= MAX_SOCKETS) return deny(503)
    socket.setTimeout(0)
    hub.handleUpgrade(req, socket, head, ws => {
      const delivery = req.headers['x-herness-delivery'] === 'message'
      const entry = { inbox, credential, delivery, alive: true }
      subscriptions.set(ws, entry)
      ws.on('pong', () => { entry.alive = true })
      ws.on('message', () => ws.terminate())
      ws.on('error', () => ws.terminate())
      ws.on('close', () => subscriptions.delete(ws))
      ws.send(delivery ? '{"type":"ready","delivery":"message"}' : READY)
    })
  }
  const timer = setInterval(() => {
    for (const [ws, entry] of subscriptions) {
      if (!entry.alive || !auth.valid(entry.credential)) {
        ws.terminate()
        continue
      }
      entry.alive = false
      ws.ping()
    }
  }, PING_MS).unref()

  return {
    upgrade,
    changed(to, seq, body) {
      let packet
      for (const [ws, entry] of subscriptions) {
        if (entry.inbox !== to || ws.readyState !== WebSocket.OPEN) continue
        if (!auth.valid(entry.credential) || ws.bufferedAmount > MAX_BACKLOG) ws.terminate()
        else if (entry.delivery) {
          packet ??= JSON.stringify({ type: 'message', seq, body })
          ws.send(packet)
        } else ws.send(CHANGED)
      }
    },
    close() {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      for (const ws of subscriptions.keys()) ws.terminate()
      subscriptions.clear()
      hub.close()
    },
  }
}
