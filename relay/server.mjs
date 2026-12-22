// Single-operator, opaque message queue. No access to device keys or project files.
import { createAuth } from './auth.mjs'
import { events } from './events.mjs'
import { createServer as createTLS } from 'node:https'
import { isIPv4 } from 'node:net'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const HOST = '127.0.0.1'
const TTL = 60 * 60 * 1000
// Presence and view snapshots are rejected by clients after 40s (+5s of
// tolerated clock skew). Do not fill the hour-long inbox with expired frames.
const PRESENCE_TTL = 45000
const MAX_BODY = 131072
const MAX_RECORDS = 32768
const MAX_INBOX = 16384
const MAX_ADDRESSES = 64
const MAX_BYTES = 128 * 1024 * 1024

function openQueue(path) {
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=1000;
      PRAGMA wal_autocheckpoint=256;
      PRAGMA journal_size_limit=4194304;
      CREATE TABLE IF NOT EXISTS messages(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL,
        expires INTEGER NOT NULL, body TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS page ON messages(recipient,seq);
      CREATE INDEX IF NOT EXISTS expiry ON messages(expires);
      CREATE TABLE IF NOT EXISTS inboxes(
        recipient TEXT PRIMARY KEY, records INTEGER NOT NULL, bytes INTEGER NOT NULL
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS added AFTER INSERT ON messages BEGIN
        INSERT INTO inboxes VALUES(new.recipient,1,length(new.body))
        ON CONFLICT(recipient) DO UPDATE SET records=records+1, bytes=bytes+excluded.bytes;
      END;
      CREATE TRIGGER IF NOT EXISTS removed AFTER DELETE ON messages BEGIN
        UPDATE inboxes SET records=records-1, bytes=bytes-length(old.body)
          WHERE recipient=old.recipient;
        DELETE FROM inboxes WHERE recipient=old.recipient AND records=0;
      END;
    `)
    const expire = db.prepare('DELETE FROM messages WHERE expires <= ?')
    const usage = db.prepare(`
      SELECT count(*) addresses, total(records) records, total(bytes) bytes,
        total(CASE WHEN recipient=? THEN records ELSE 0 END) inbox FROM inboxes
    `)
    const add = db.prepare('INSERT INTO messages(recipient,expires,body) VALUES(?,?,?)')
    const page = db.prepare(`
      SELECT seq,body FROM messages WHERE recipient=? AND seq>? AND expires>?
      ORDER BY seq LIMIT 16
    `)
    return {
      clean: now => expire.run(now),
      poll: (to, after, now) => ({ messages: page.all(to, after, now) }),
      send(to, body, now, presence) {
        db.exec('BEGIN IMMEDIATE')
        try {
          expire.run(now)
          const stats = usage.get(to)
          const full = stats.records >= MAX_RECORDS || stats.bytes + body.length > MAX_BYTES ||
            stats.inbox >= MAX_INBOX || (!stats.inbox && stats.addresses >= MAX_ADDRESSES)
          const result = full ? null : { seq: add.run(to, now + (presence ? PRESENCE_TTL : TTL), body).lastInsertRowid }
          db.exec('COMMIT')
          return result
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK')
          throw error
        }
      },
      close: () => db.close(),
    }
  } catch (error) {
    db.close()
    throw error
  }
}

function rateLimit(burst, perSecond) {
  let credits = burst
  let last = performance.now()
  return () => {
    const now = performance.now()
    credits = Math.min(burst, credits + (now - last) * perSecond / 1000)
    last = now
    if (credits < 1) return false
    credits--
    return true
  }
}

function handler(queue, auth, stream, clock, allowed, rejected) {
  return (req, res) => {
    function reply(status, data) {
      if (res.destroyed || res.writableEnded) return
      if (!req.complete) res.setHeader('Connection', 'close')
      if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer')
      if (status === 429) res.setHeader('Retry-After', '1')
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    const fail = status => reply(status, { error: status })
    if (auth.handle(req, res)) return
    if (!auth.valid(req.headers.authorization)) {
      return fail(rejected() ? 401 : 429)
    }
    if (!allowed()) return fail(429)
    const sending = req.url === '/v1/send'
    if (!sending && req.url !== '/v1/poll') return fail(404)
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return fail(405)
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return fail(415)
    }
    // Include room for JSON escaping of quotes and backslashes.
    const limit = sending ? 2 * MAX_BODY + 1024 : 1024
    if (Number(req.headers['content-length']) > limit) return fail(413)
    const chunks = []
    let bytes = 0
    req.on('error', () => res.destroy())
    req.on('data', chunk => {
      bytes += chunk.length
      if (bytes > limit) return fail(413)
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (bytes > limit || res.destroyed) return
      let payload
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return fail(400)
      }
      const { to, body, after } = payload ?? {}
      if (typeof to !== 'string' || !/^[0-9a-f]{64}$/.test(to) || Object.keys(payload).length !== 2) {
        return fail(400)
      }
      if (sending) {
        if (typeof body !== 'string' || !body.length) return fail(400)
        if (body.length > MAX_BODY) return fail(413)
        if (/[^\x20-\x7e]/.test(body)) return fail(400)
      } else if (!Number.isSafeInteger(after) || after < 0) {
        return fail(400)
      }
      try {
        const result = sending ? queue.send(to, body, clock(), req.headers['x-herness-lifetime'] === 'presence') : queue.poll(to, after, clock())
        if (result === null) return fail(507)
        reply(200, result)
        if (sending) stream.changed(to, result.seq, body)
      } catch {
        fail(503)
      }
    })
  }
}

function configuredToken() {
  if (process.env.HERNESS_TOKEN !== undefined) return process.env.HERNESS_TOKEN
  const dir = process.env.CREDENTIALS_DIRECTORY
  if (dir) return readFileSync(join(dir, 'HERNESS_TOKEN'), 'utf8').trimEnd()
}

export async function start({
  token = configuredToken(),
  dbPath = process.env.HERNESS_DB ?? './relay.sqlite',
  port = Number(process.env.HERNESS_PORT ?? 8787),
  clock = Date.now,
  accountFile = process.env.HERNESS_ACCOUNT,
  trustProxy = process.env.HERNESS_TRUST_PROXY === '1',
  lanIp = process.env.HERNESS_LAN_IP,
  tlsCert = process.env.HERNESS_TLS_CERT,
  tlsKey = process.env.HERNESS_TLS_KEY,
} = {}) {
  if ((token !== undefined || !accountFile) && (typeof token !== 'string' || !/^[a-zA-Z0-9_-]{32,128}$/.test(token))) {
    throw Error('Требуется HERNESS_TOKEN из 32–128 символов A–Z, a–z, 0–9, _ или -.')
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !dbPath) {
    throw Error('Проверь HERNESS_PORT и HERNESS_DB.')
  }
  // The default listener stays behind a loopback proxy. Direct LAN use
  // requires a private bind address, a trusted TLS certificate and no proxy.
  const lan = lanIp !== undefined || tlsCert !== undefined || tlsKey !== undefined
  if (lan && (!isIPv4(lanIp) || !/^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(lanIp)
    || !tlsCert || !tlsKey || trustProxy)) {
    throw Error('Для LAN укажи частный IPv4, сертификат и ключ TLS. Отключи HERNESS_TRUST_PROXY.')
  }
  const host = lan ? lanIp : HOST
  const options = {
    maxHeaderSize: 8192, headersTimeout: 10000, requestTimeout: 15000,
    connectionsCheckingInterval: 5000,
  }
  const server = lan ? createTLS({
    ...options, cert: readFileSync(tlsCert), key: readFileSync(tlsKey), minVersion: 'TLSv1.2',
  }) : createServer(options)
  const queue = openQueue(dbPath)
  let auth, stream
  try {
    auth = createAuth({ token, accountFile, trustProxy, clock, dbPath })
    const allowed = rateLimit(150, 20)
    const rejected = rateLimit(15, 5)
    stream = events(auth, allowed, rejected)
    server.on('request', handler(queue, auth, stream, clock, allowed, rejected))
    server.on('upgrade', stream.upgrade)
    server.maxConnections = 128
    server.setTimeout(20000)
    queue.clean(clock())
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, resolve)
    })
  } catch (error) {
    stream?.close()
    auth?.close()
    queue.close()
    throw error
  }
  const timer = setInterval(() => {
    try { queue.clean(clock()) } catch { console.error('Ошибка очистки очереди.') }
  }, 60000).unref()
  let closing
  const actual = server.address().port
  return {
    port: actual,
    url: (lan ? 'https://' : 'http://') + host + ':' + actual,
    close() {
      clearInterval(timer)
      stream.close()
      return closing ??= new Promise(resolve => server.close(() => {
        auth.close()
        queue.close()
        resolve()
      }))
    },
  }
}

if (import.meta.main) {
  process.umask(0o077)
  try {
    const relay = await start()
    console.log(relay.url)
    process.once('SIGINT', relay.close)
    process.once('SIGTERM', relay.close)
  } catch {
    console.error('Сервер не запущен. Проверь параметры входа, базы, порта и TLS.')
    process.exitCode = 1
  }
}
