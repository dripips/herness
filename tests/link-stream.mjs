// The 3s polling timer is active but should be idle. No manual refresh below.
// Two webviews, the native transport and a real private SQLite relay.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { EventEmitter, once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { events } from '../relay/events.mjs'
import { bridge, harness } from './link-harness.mjs'

const { a, b, errors, token, url, close, restartRelay } = await harness({ liveEvents: true })
async function click(p, cmd) {
  await p.locator('[data-do^="link-' + cmd + '"]:visible').first().click()
  await p.locator('#link-panel[aria-busy]').waitFor({ state: 'hidden' })
}
const waitReady = (p, count = 1) => p.waitForFunction(n =>
  testbed.notifications?.filter(x => x === 'ready').length >= n, count)
const pollCount = p => p.evaluate(() => testbed.calls.filter(c => c.op === 'poll').length)
const received = (p, state) => p.waitForFunction(s =>
  JSON.parse(sessionStorage.saved).network.outgoing[0]?.state === s, state)

try {
  for (const p of [a, b]) {
    await click(p, 'open')
    await p.fill('#link-url', url)
    await click(p, 'method:key')
    await p.fill('#link-token', token)
    await click(p, 'configure')
    await waitReady(p)
    await p.getByText('В реальном времени', { exact: false }).first().waitFor()
  }
  const quiet = await pollCount(a)
  await a.waitForTimeout(3300)
  assert.equal(await pollCount(a), quiet, 'quiet socket must not poll every 3s')
  await click(b, 'invite')
  const code = await b.inputValue('#link-code')
  await click(a, 'join')
  await a.fill('#link-paste', code)
  await click(a, 'request')
  await click(b, 'accept')
  await b.waitForFunction(() => JSON.parse(sessionStorage.saved).network.peers[0]?.ready)
  await click(b, 'peer:')
  await click(b, 'grant')
  await b.selectOption('#link-access', 'project')
  await b.check('#link-progress')
  await b.check('#link-consent')
  await click(b, 'allow')
  await a.waitForFunction(() => JSON.parse(sessionStorage.saved).network.peers[0]?.projects[0])
  await click(a, 'peer:')
  await click(a, 'project:')
  await a.selectOption('#link-match', 'one')
  await a.fill('#link-text', 'Проверь тестовую папку')
  const start = performance.now()
  await click(a, 'send')
  await b.waitForFunction(() => testbed.running.has('BS-001'))
  await received(a, 'active')
  const elapsed = Math.round(performance.now() - start)
  await b.evaluate(() => testbed.running.get('BS-001').events.onmessage({
    kind: 'delta', text: 'Читаю проект',
  }))
  await a.locator('.link-progress').getByText('Читаю проект').waitFor()
  await restartRelay()
  await Promise.all([waitReady(a, 2), waitReady(b, 2)])
  await b.evaluate(() => testbed.finish('BS-001'))
  await received(a, 'done')
  assert.equal(await b.evaluate(() => testbed.history.length), 1)
  assert.deepEqual(errors, [])
  console.log('Native WebSocket, idle, pairing, launch, progress, reconnect and completion passed. Local roundtrip', elapsed, 'ms')
} finally {
  await close()
}

// Older proxies may serve HTTP endpoints correctly but reject an Upgrade.
const legacy = await harness({ liveEvents: true })
let polls = 0, denied = 0
const old = createServer((req, res) => {
  req.resume()
  if (req.url === '/v1/events') {
    denied++
    res.writeHead(404).end()
  } else if (req.url === '/v1/poll' && req.headers.authorization === 'Bearer ' + legacy.token) {
    polls++
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"messages":[]}')
  } else res.writeHead(400).end()
})
try {
  old.listen(0, '127.0.0.1')
  await once(old, 'listening')
  const p = legacy.a
  await click(p, 'open')
  await p.fill('#link-url', 'http://127.0.0.1:' + old.address().port)
  await click(p, 'method:key')
  await p.fill('#link-token', legacy.token)
  await click(p, 'configure')
  await p.waitForFunction(() => testbed.notifications?.includes('offline'))
  const startPolls = polls
  await p.waitForFunction(() => testbed.calls.filter(c => c.op === 'poll').length >= 2)
  // The webview records an invocation before the native HTTP call reaches
  // this proxy. Wait for delivery, including a rejected Upgrade, on the wire.
  const signal = AbortSignal.timeout(5000)
  while (polls <= startPolls || denied < 1) await once(old, 'request', { signal })
  assert.ok(polls > startPolls && denied >= 1)
  assert.equal(await p.getByText('В реальном времени', { exact: false }).count(), 0)
  assert.deepEqual(legacy.errors, [])
  console.log('Legacy HTTP-only fallback continued polling after a failed WebSocket upgrade')
} finally {
  await legacy.close()
  old.close()
}

// Hold the webview cursor explicitly to exercise bursts, HTTP overlap, and
// lost receipt recovery. Use the real hub and native sender and receiver.
async function nativeDelivery() {
  const temp = await mkdtemp(join(tmpdir(), 'herness-native-delivery-'))
  const token = randomBytes(32).toString('base64url')
  const hub = events({valid: h => h === 'Bearer ' + token}, () => true, () => true)
  const notices = new EventEmitter()
  const src = bridge(join(temp, 'src'))
  const dst = bridge(join(temp, 'dst'), ({event}) => notices.emit(event))
  const wait = name => once(notices, name, {signal: AbortSignal.timeout(5000)})
  const rows = []
  let legacy = false, http = 0, socket
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const {to, after, body} = JSON.parse(Buffer.concat(chunks).toString())
    res.writeHead(200, {'Content-Type':'application/json'})
    if (req.url === '/v1/send') {
      // Global IDs can have gaps larger than the maximum page size.
      const seq = (rows.length + 1) * 31
      rows.push({seq, body})
      res.end(JSON.stringify({seq}))
      hub.changed(to, seq, body)
    } else {
      http++
      res.end(JSON.stringify({messages: rows.filter(m => m.seq > after).slice(0, 16)}))
    }
  })
  server.on('upgrade', (req, client, head) => {
    assert.equal(req.headers['x-herness-delivery'], 'message')
    if (legacy) delete req.headers['x-herness-delivery']
    socket = client
    hub.upgrade(req, client, head)
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const config = {op:'configure', url:'http://127.0.0.1:' + server.address().port, token}
    await src.call(config)
    const {id:to} = await dst.call(config)
    let after = 0
    const watch = async () => {
      const ready = wait('ready')
      await dst.call({op:'watch'})
      await ready
    }
    const send = async (count, online = true) => {
      for (let i = 0; i < count; i++) {
        const wake = online && wait('changed')
        await src.call({op:'send',to,data:{turn:rows.length+1}})
        if (wake) await wake
      }
    }
    const expect = async (count, httpCalls) => {
      const before = http
      const page = await dst.call({op:'poll',after})
      assert.equal(http-before,httpCalls)
      assert.equal(page.messages.length,count)
      assert.deepEqual(page.messages.map(m => m.data.turn),Array.from({length:count}, (_,i) => after/31+i+1))
      after += 31*count
      assert.equal(page.cursor,after)
      if (count < 16) assert.equal(page.more,false)
    }
    await send(2,false)
    await watch()
    await send(1)      // A newer live envelope must not skip the offline rows.
    await expect(3,1)
    await send(1)
    await expect(1,0)  // Direct push. No HTTP read.
    hub.changed(to,rows.at(-1).seq,rows.at(-1).body)
    await send(18)
    await expect(16,0)
    await expect(2,0)
    await send(33)     // Beyond the native buffer. Drain in durable order.
    await expect(16,1)
    await expect(16,1)
    await expect(1,1)
    await send(1)
    await expect(1,0)
    const offline = wait('offline')
    socket.destroy()
    await offline
    await send(1,false)
    legacy = true
    await watch()
    await expect(1,1)
    await send(1)
    await expect(1,1)  // Pre-push servers keep sending wake-ups.
    console.log('Native delivery: catch-up, 19 live envelopes without HTTP reads, duplicate, burst recovery and legacy WebSocket passed')
  } finally {
    await Promise.all([src.close(),dst.close()])
    hub.close()
    server.close()
    await rm(temp,{recursive:true,force:true})
  }
}
await nativeDelivery()
