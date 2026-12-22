import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { start } from './server.mjs'

const token = randomBytes(32).toString('base64url')
const address = () => randomBytes(32).toString('hex')
const a = address(), b = address()
const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
const TTL = 3600000

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'herness-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'queue.sqlite')
}

async function fixture(t, options = {}) {
  const relay = await start({ token, port: 0, dbPath: ':memory:', ...options })
  t.after(() => relay.close())
  assert.equal(relay.url, 'http://127.0.0.1:' + relay.port)
  const route = path => relay.url + '/v1/' + path
  const post = (path, data, opts) => fetch(route(path), {
    method: 'POST', headers, body: JSON.stringify(data), ...opts,
  })
  async function ok(path, data) {
    const response = await post(path, data)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  return { ...relay, route, post,
    send: (to, body) => ok('send', { to, body }),
    poll: async (to, after = 0) => (await ok('poll', { to, after })).messages,
  }
}

test('requires a valid operator token and checks it on both routes', async t => {
  for (const invalid of ['', token.slice(0, 31), token.repeat(3), token + '!']) {
    await assert.rejects(start({ token: invalid, port: 0, dbPath: ':memory:' }), /HERNESS_TOKEN/)
  }
  const r = await fixture(t)
  for (const path of ['poll', 'send']) {
    for (const auth of ['', token, 'Bearer ' + randomBytes(32).toString('base64url')]) {
      const res = await r.post(path, { to: a, body: 'fake' }, { headers: { ...headers, Authorization: auth } })
      assert.equal(res.status, 401)
      assert.equal(res.headers.get('www-authenticate'), 'Bearer')
    }
  }
  assert.deepEqual(await r.poll(a), [])
  assert.equal((await r.post('unknown', {})).status, 404)
  assert.equal((await fetch(r.route('poll'), { headers })).status, 405)
  assert.equal((await r.post('send', {}, { headers: { ...headers, 'Content-Type': 'text/plain' } })).status, 415)
})

test('ordered polling is idempotent and cursor gaps between recipients are safe', async t => {
  const r = await fixture(t)
  const expected = []
  for (let i = 0; i < 19; i++) {
    const body = 'v1.' + i
    expected.push({ ...await r.send(a, body), body })
    if (i === 6) assert.deepEqual(await r.send(b, 'other'), { seq: 8 })
  }
  assert.deepEqual(await r.poll(b), [{ seq: 8, body: 'other' }])
  const page = await r.poll(a)
  assert.deepEqual(page, expected.slice(0, 16))
  assert.deepEqual(await r.poll(a), page)
  assert.deepEqual(await r.poll(a, page.at(-1).seq), expected.slice(16))
  assert.deepEqual(await r.poll(a, expected.at(-1).seq), [])
})

test('reopen preserves messages, removes expired rows and never resets seq', async t => {
  let now = Date.now()
  const dbPath = temp(t)
  const reopen = () => fixture(t, { dbPath, clock: () => now })
  const first = await reopen()
  const saved = await first.send(a, 'before')
  await first.close()
  now += TTL - 1
  const second = await reopen()
  assert.deepEqual(await second.poll(a), [{ ...saved, body: 'before' }])
  now++
  assert.deepEqual(await second.poll(a), [])
  await second.close()
  const third = await reopen()
  const check = new DatabaseSync(dbPath, { readOnly: true })
  for (const table of ['messages', 'inboxes']) {
    assert.equal(check.prepare('SELECT count(*) n FROM ' + table).get().n, 0)
  }
  check.close()
  const next = await third.send(b, 'after')
  assert.ok(next.seq > saved.seq)
  await third.close()
})

test('payload and wire limits include chunked requests, escaped ASCII and cursors', async t => {
  const r = await fixture(t)
  for (const to of ['A'.repeat(64), a.slice(1), a + 'a', {}, 42]) {
    assert.equal((await r.post('send', { to, body: 'abc' })).status, 400)
  }
  for (const body of [null, '', '🚀', 'x\ny', 0, ['x']]) {
    assert.equal((await r.post('send', { to: a, body })).status, 400)
  }
  for (const after of [undefined, -1, 0.5, '2', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await r.post('poll', { to: a, after })).status, 400)
  }
  assert.equal((await r.post('send', {}, { body: '{' })).status, 400)
  assert.equal((await r.post('send', { to: a, body: 'x'.repeat(131073) })).status, 413)
  assert.equal((await r.post('poll', {}, { body: ' '.repeat(1025) })).status, 413)
  const chunked = await new Promise((resolve, reject) => {
    const req = request(r.route('poll'), { method: 'POST', headers }, res => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.write(' '.repeat(512))
    req.end(' '.repeat(513))
  })
  assert.equal(chunked, 413)
  const body = '"'.repeat(131072)
  const result = await r.send(a, body)
  assert.deepEqual(await r.poll(a), [{ ...result, body }])
})

test('address quota never evicts live rows and is reclaimed at expiry', async t => {
  let now = Date.now()
  const r = await fixture(t, { clock: () => now })
  await r.send(a, 'first')
  for (let i = 1; i < 64; i++) await r.send(address(), 'test')
  assert.equal((await r.post('send', { to: b, body: 'more' })).status, 507)
  await r.send(a, 'second')
  assert.equal((await r.poll(a)).length, 2)
  now += TTL
  await r.send(b, 'new')
  assert.equal((await r.poll(a)).length, 0)
})

test('persistent per-address and global limits apply even after a restart', async t => {
  const dbPath = temp(t)
  const first = await fixture(t, { dbPath })
  await first.close()
  const insert = recipient => {
    const db = new DatabaseSync(dbPath)
    db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<16384)
      INSERT INTO messages(recipient, expires, body) SELECT ?,?,'test' FROM n`)
      .run(recipient, Date.now() + TTL)
    db.close()
  }
  insert(a)
  const second = await fixture(t, { dbPath })
  assert.equal((await second.post('send', { to: a, body: 'more' })).status, 507)
  await second.close()
  insert(address())
  const third = await fixture(t, { dbPath })
  assert.equal((await third.post('send', { to: b, body: 'more' })).status, 507)
  assert.equal((await third.poll(a)).length, 16)
  await third.close()
})

test('invalid attempts do not consume the authenticated burst allowance', async t => {
  const r = await fixture(t)
  const burst = async (count, opts) => {
    const status = new Set()
    for (let i = 0; i < count && !status.has(429); i++) {
      const batch = await Promise.all(Array.from({ length: 16 }, () => r.post('poll', { to: a, after: 0 }, opts)))
      for (const res of batch) {
        status.add(res.status)
        if (res.status === 429) assert.equal(res.headers.get('retry-after'), '1')
        await res.text()
      }
    }
    return status
  }
  assert.deepEqual(await burst(4, { headers: {} }), new Set([401, 429]))
  assert.deepEqual(await r.poll(a), [])
  assert.deepEqual(await burst(20), new Set([200, 429]))
})
