// Password and legacy-key clients on a private, temporary relay. Simulate
// expiration at the relay, keeping the devices' local clocks and keys intact.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { makeAccount } from '../relay/auth.mjs'
import { harness } from './link-harness.mjs'

const password = randomBytes(32).toString('base64url')
const login = 'fixture-local'
const account = await makeAccount(login, password)
let now = Date.now()
const { a, b, token, errors, url, close } = await harness({
  liveEvents: true, account, clock: () => now,
})

const state = p => p.evaluate(() => JSON.parse(sessionStorage.saved))
const network = async p => (await state(p)).network
async function click(p, cmd) {
  await p.locator('[data-do^="link-' + cmd + '"]:visible').first().click()
  await p.locator('#link-panel[aria-busy]').waitFor({ state: 'hidden' })
}
async function signIn(value) {
  await a.fill('#link-login', login)
  await a.fill('#link-password', value)
  await click(a, 'configure')
}
async function assertClean(p) {
  const serialized = JSON.stringify(await state(p))
  for (const secret of [token, password, login, account.hash]) assert.ok(!serialized.includes(secret))
  // Session bearers and challenge halves are 32 bytes encoded as base64url.
  assert.ok(!/"(?:password|token|challenge)":|"[\w-]{43}"/.test(serialized))
}
const ready = (p, count = 1) => p.waitForFunction(n =>
  testbed.notifications?.filter(x => x === 'ready').length >= n, count)
try {
  await click(a, 'open')
  await a.fill('#link-url', url)
  await signIn('wrong-password-for-fixture')
  await a.locator('#link-error:visible').waitFor()
  assert.equal(await a.inputValue('#link-password'), '')
  assert.ok(!(await network(a))?.enabled)
  await signIn(password)
  await ready(a)
  await assertClean(a)
  await click(b, 'open')
  await b.fill('#link-url', url)
  await click(b, 'method:key')
  await b.fill('#link-token', token)
  await click(b, 'configure')
  await ready(b)
  await click(a, 'invite')
  const code = await a.inputValue('#link-code')
  await click(b, 'join')
  await b.fill('#link-paste', code)
  await click(b, 'request')
  await click(a, 'accept')
  await a.waitForFunction(() => JSON.parse(sessionStorage.saved).network.peers[0]?.ready)
  await click(a, 'peer:')
  await click(a, 'grant')
  await a.check('#link-consent')
  await click(a, 'allow')
  await b.waitForFunction(() => JSON.parse(sessionStorage.saved).network.peers[0]?.projects[0])
  await click(a, 'back')
  const before = await network(a)
  assert.equal(before.peers[0].grants.length, 1)
  now += 30 * 86400000
  // A notification to the expired session closes the subscription. HTTP
  // also stops authorizing it. The original key on B still works.
  await click(b, 'sync')
  await a.waitForFunction(() => testbed.notifications?.includes('offline'))
  await a.locator('#link-error:visible').waitFor()
  await click(a, 'reauth')
  assert.equal(await a.inputValue('#link-url'), url)
  assert.ok(await a.locator('#link-url').evaluate(node => node.readOnly))
  await signIn(password)
  await ready(a, 2)
  await click(a, 'sync')
  await click(b, 'sync')
  assert.equal(await a.locator('#link-error:visible').count(), 0)
  assert.equal(await b.locator('#link-error:visible').count(), 0)
  const after = await network(a)
  assert.equal(after.id, before.id)
  assert.equal(after.url, before.url)
  assert.equal(after.peers[0].session, before.peers[0].session)
  assert.deepEqual(after.peers[0].grants, before.peers[0].grants)
  assert.ok(after.cursor > before.cursor)
  for (const p of [a, b]) await assertClean(p)
  assert.deepEqual(errors, [])
  console.log('Password login, legacy key, session expiry, reauth, native WS, grants and persistence passed')
} finally {
  await close()
}
