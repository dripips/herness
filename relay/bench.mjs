// Local, synthetic traffic only. Keep the driver out of the measured process.
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { Agent, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

if (process.argv[2] === '--worker' && process.send) {
  const { start } = await import('./server.mjs')
  const relay = await start({ port: 0 })
  const cpu = process.cpuUsage()
  const initial = process.memoryUsage.rss()
  process.send(relay.url)
  process.once('message', async () => {
    const { user, system } = process.cpuUsage(cpu)
    const peak = process.resourceUsage().maxRSS
    await relay.close()
    process.send({ initialRSS: initial, peakKiB: peak, cpuMs: (user + system) / 1000 })
    process.disconnect()
  })
} else {
  for (const n of [2, 10]) await profile(n)
}

function message(worker) {
  return new Promise((resolve, reject) => {
    const exit = () => reject(Error('Сервер остановился до окончания замера'))
    worker.once('exit', exit)
    worker.once('message', value => {
      worker.off('exit', exit)
      resolve(value)
    })
  })
}

async function profile(devices) {
  const dir = mkdtempSync(join(tmpdir(), 'herness-bench-'))
  const token = randomBytes(32).toString('base64url')
  const worker = fork(new URL(import.meta.url), ['--worker'], {
    env: { ...process.env, HERNESS_TOKEN: token, HERNESS_DB: join(dir, 'test.sqlite') },
  })
  const agent = new Agent({ keepAlive: true, maxSockets: 32 })
  const sockets = new Set()
  const times = []
  const disk = () => readdirSync(dir).reduce((n, file) => n + statSync(join(dir, file)).size, 0)
  try {
    const url = await message(worker)
    const post = (route, payload) => new Promise((resolve, reject) => {
      const start = performance.now()
      const data = JSON.stringify(payload)
      const req = request(url + '/v1/' + route, {
        agent, method: 'POST', headers: {
          Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
      }, res => {
        let body = ''
        res.on('data', chunk => { body += chunk })
        res.on('error', reject)
        res.on('end', () => {
          times.push(performance.now() - start)
          if (res.statusCode !== 200) return reject(Error('HTTP ' + res.statusCode))
          resolve(JSON.parse(body))
        })
      })
      req.on('socket', socket => sockets.add(socket))
      req.on('error', reject)
      req.end(data)
    })
    const peers = Array.from({ length: devices }, () => ({
      id: randomBytes(32).toString('hex'), after: 0,
    }))
    let sent = 0, received = 0
    const send = (sender, to, length) => {
      const body = ('v1.' + sender.id + '.' + randomBytes(length).toString('base64url')).slice(0, length)
      sent++
      return post('send', { to: to.id, body })
    }
    const epoch = performance.now()
    for (let second = 0; second < 60; second += 3) {
      await wait(Math.max(0, epoch + 1000 * second - performance.now()))
      const batch = []
      for (const [i, device] of peers.entries()) {
        if (second % 15 === 0) {
          for (const to of peers) if (to !== device) batch.push(send(device, to, 1024))
        }
        const next = peers[(i + 1) % devices]
        if (second === 6) batch.push(send(device, next, 2048))
        if (second === 9) batch.push(send(next, device, 8192))
      }
      await Promise.all(batch)
      await Promise.all(peers.map(async peer => {
        const { messages } = await post('poll', { to: peer.id, after: peer.after })
        for (const { seq } of messages) {
          if (seq <= peer.after) throw Error('Курсор не продвинулся')
          peer.after = seq
          received++
        }
      }))
    }
    await wait(Math.max(0, epoch + 60000 - performance.now()))
    const elapsed = performance.now() - epoch
    if (received !== sent) throw Error('Получены не все сообщения')
    const bytes = key => [...sockets].reduce((n, s) => n + s[key], 0)
    times.sort((a, b) => a - b)
    const percentile = p => Number(times[Math.ceil(times.length * p) - 1].toFixed(2))
    const openBytes = disk()
    const result = message(worker)
    worker.send('finish')
    const stats = await result
    console.log(JSON.stringify({
      devices, durationMs: Math.round(elapsed), sent, received, requests: times.length,
      p50Ms: percentile(.5), p95Ms: percentile(.95), worstMs: percentile(1),
      inBytes: bytes('bytesWritten'), outBytes: bytes('bytesRead'),
      openBytes, closedBytes: disk(), ...stats,
    }))
  } finally {
    agent.destroy()
    if (worker.exitCode === null) {
      const stopped = new Promise(resolve => worker.once('exit', resolve))
      worker.kill()
      await stopped
    }
    rmSync(dir, { recursive: true, force: true })
  }
}
