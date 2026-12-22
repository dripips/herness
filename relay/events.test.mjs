import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server as HttpsServer, request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'
import { start } from './server.mjs'

const token = randomBytes(32).toString('base64url')
const id = () => randomBytes(32).toString('hex')
const headers = { Authorization: 'Bearer ' + token }
const opts = { token, port: 0, dbPath: ':memory:' }
const subscribe = (relay, inbox, extra = {}, path = '/v1/events') =>
  new WebSocket(relay.url.replace(/^http/, 'ws') + path, {
    headers: { ...headers, 'X-Herness-Inbox': inbox, ...extra },
  })
async function rpc(relay, op, args, extra = {}) {
  const res = await fetch(relay.url + '/v1/' + op, {
    method: 'POST', headers: { ...headers, ...extra, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  })
  assert.equal(res.status, 200)
  return res.json()
}
const message = async ws => {
  const [data, binary] = await once(ws, 'message', { signal: AbortSignal.timeout(3000) })
  assert.equal(binary, false)
  return JSON.parse(data)
}

test('presence expires only after the lease including skew, commands survive', async t => {
  let now = Date.now()
  const relay = await start({ ...opts, clock: () => now })
  t.after(() => relay.close())
  const to = id()
  await rpc(relay, 'send', { to, body: 'view' }, { 'X-Herness-Lifetime': 'presence' })
  const command = await rpc(relay, 'send', { to, body: 'command' })
  now += 44999
  assert.equal((await rpc(relay, 'poll', { to, after: 0 })).messages.length, 2)
  now += 1
  assert.deepEqual((await rpc(relay, 'poll', { to, after: 0 })).messages, [{ ...command, body: 'command' }])
})

test('stream requires a valid native handshake, inbox and exact event path', async t => {
  const relay = await start(opts)
  t.after(() => relay.close())
  for (const [inbox, changes, status, path] of [
    [id(), { Authorization: '' }, 401],
    [id(), { Authorization: 'Bearer bad' }, 401],
    ['wrong', {}, 400],
    [id(), { Origin: 'https://example.test' }, 400],
    [id(), {}, 404, '/v1/events?ignored=true'],
  ]) {
    const [error] = await once(subscribe(relay, inbox, changes, path), 'error')
    assert.match(error.message, new RegExp(String(status)))
  }
})

test('inbox wake-ups are scoped, opaque and preserve offline cursor catch-up', async t => {
  const relay = await start(opts)
  t.after(() => relay.close())
  const to = id()
  const send = (to, body) => rpc(relay, 'send', { to, body })
  const before = await send(to, 'before')
  const socket = subscribe(relay, to)
  assert.deepEqual(await message(socket), { type: 'ready' })
  const wakeups = []
  socket.on('message', data => wakeups.push(JSON.parse(data)))
  await send(id(), 'other')
  const changed = message(socket)
  const during = await send(to, 'during')
  await changed
  const page = await rpc(relay, 'poll', { to, after: 0 })
  assert.deepEqual(page.messages, [{ ...before, body: 'before' }, { ...during, body: 'during' }])
  const closed = once(socket, 'close')
  socket.close()
  await closed
  assert.deepEqual(wakeups, [{ type: 'changed' }])
  const missed = await send(to, 'offline')
  const next = subscribe(relay, to)
  assert.deepEqual(await message(next), { type: 'ready' })
  assert.deepEqual(await rpc(relay, 'poll', { to, after: during.seq }),
    { messages: [{ ...missed, body: 'offline' }] })
  const end = once(next, 'close')
  await relay.close()
  await end
})

test('opt-in live delivery is ordered, scoped, durable and interoperable with legacy wakes', async t => {
  const relay = await start(opts)
  t.after(() => relay.close())
  const to = id()
  const send = body => rpc(relay, 'send', { to, body })
  const before = await send('before')
  const live = subscribe(relay, to, { 'X-Herness-Delivery': 'message' })
  assert.deepEqual(await message(live), { type: 'ready', delivery: 'message' })
  const legacy = subscribe(relay, to)
  await message(legacy)
  await rpc(relay, 'send', {to:id(),body:'other'})
  const rows = [{ ...before, body: 'before' }]
  for (const body of ['one', 'two', 'v1.'+'a'.repeat(131069)]) {
    const next = message(live), wake = message(legacy)
    const {seq} = await send(body)
    assert.deepEqual(await next, { type: 'message', seq, body })
    assert.deepEqual(await wake, { type: 'changed' })
    rows.push({seq,body})
  }
  assert.deepEqual(await rpc(relay,'poll',{to,after:0}),{messages:rows})
  live.close()
  legacy.close()
})

test('notification socket cannot submit messages', async t => {
  const relay = await start(opts)
  t.after(() => relay.close())
  const to = id(), socket = subscribe(relay, to)
  await message(socket)
  const closed = once(socket, 'close')
  socket.send(JSON.stringify({ to, body: 'test' }))
  await closed
  assert.deepEqual(await rpc(relay, 'poll', { to, after: 0 }), { messages: [] })
})

test('direct LAN rejects incomplete TLS, non-private addresses and forwarded client IPs', async () => {
  const tls = { tlsCert: 'unused.crt', tlsKey: 'unused.key' }
  for (const invalid of [
    { lanIp: '10.0.0.1' }, tls, { ...tls, lanIp: '0.0.0.0' },
    { ...tls, lanIp: '172.32.0.1' }, { ...tls, lanIp: '127.0.0.1' },
    { ...tls, lanIp: '192.168.0.3', trustProxy: true },
  ]) await assert.rejects(start({ ...opts, ...invalid }), /LAN/)
})

test('LAN listener requires trusted TLS for both requests and live subscriptions', async t => {
  // Exercise the LAN startup path without exposing a port outside the fixture.
  const ip = '192.168.10.32'
  const listen = HttpsServer.prototype.listen
  t.mock.method(HttpsServer.prototype, 'listen', function (port, host, callback) {
    assert.equal(host, ip)
    return listen.call(this, port, '127.0.0.1', callback)
  })
  const tmp = mkdtempSync(join(tmpdir(), 'herness-test-lan-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const tlsCert = join(tmp, 'cert.pem'), tlsKey = join(tmp, 'key.pem')
  const config = join(tmp, 'openssl.cnf')
  writeFileSync(config, '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n')
  const cert = spawnSync('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048',
    '-days', '1', '-nodes', '-config', config, '-keyout', tlsKey, '-out', tlsCert])
  if (cert.error?.code === 'ENOENT') return t.skip('OpenSSL CLI not installed')
  assert.equal(cert.status, 0)
  const relay = await start({ ...opts, lanIp: ip, tlsCert, tlsKey })
  t.after(() => relay.close())
  assert.equal(relay.url, 'https://' + ip + ':' + relay.port)
  const ca = readFileSync(tlsCert)
  const to = id()
  const poll = trusted => new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: relay.port, path: '/v1/poll', method: 'POST',
      ca: trusted, headers: { ...headers, 'Content-Type': 'application/json' },
    }, res => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject)
    req.end(JSON.stringify({ to, after: 0 }))
  })
  await assert.rejects(poll(undefined), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
  assert.equal(await poll(ca), 200)
  const ws = new WebSocket('wss://127.0.0.1:' + relay.port + '/v1/events', {
    headers: { ...headers, 'X-Herness-Inbox': to }, ca,
  })
  assert.deepEqual(await message(ws), { type: 'ready' })
  ws.close()
})
