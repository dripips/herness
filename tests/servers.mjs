// Production HTML and JavaScript with isolated fixture projects. All native
// server actions and exports stop at this host; no external servers are used.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

const browser = await chromium.launch({ channel: 'chrome', headless: true })
const page = await browser.newPage({ viewport: { width: 1376, height: 1000 }, locale: 'ru-RU' })
const errors = []
page.setDefaultTimeout(4000)
page.on('pageerror', e => errors.push(String(e)))
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
await page.route(/^https?:/, route => { errors.push('Unexpected request'); route.abort() })
await page.addInitScript(() => {
  const host = window.host = { calls: [], launches: [], exports: [], unexpected: [], fail: '', version: 'a'.repeat(64) }
  const task = (id, title, prompt, text, model, usage) => ({
    id, title, state: 'done', access: 'project', observations: [], log: [],
    last: { id: model, why: 'Разработка' },
    messages: [
      { role: 'user', text: prompt, time: '10:24' },
      { role: 'assistant', text, time: '10:25', runId: id + '-run', model, usage, tokens: 90000 },
    ],
  })
  const sol = 'gpt-6.2-sol', luna = 'gpt-6-luna', astra = 'gpt-6.3-astra'
  const project = (id, name, tasks) => ({
    id, cwd: '/mock/' + id, name, tasks, counter: tasks.length, code: id.toUpperCase(),
    sel: tasks[0].id, memo: [], pinned: [],
  })
  const data = { pid: 'shop', mode: 'auto', projects: [
    project('shop', 'Магазин', [
      task('SHOP-001', 'Расчёт срока доставки', 'Проверь, как учитываются выходные при доставке.',
        'Обновил расчёт в `delivery.ts`. Заказы, оформленные после 18 часов в пятницу, теперь отправляются в понедельник.\n\n**Проверки**\n\n- Самовывоз и доставка курьером\n- Выходные и праздничные дни\n- Переход на следующий месяц\n\nВсе 12 тестов прошли.', sol, 4230),
      task('SHOP-002', 'Сортировка каталога', 'Проверь порядок.', 'Готово.', astra, 9320),
      task('SHOP-003', 'Обновление корзины', 'Проверь корзину.', 'Готово.', luna, 530),
    ]),
    project('stock', 'Склад', [
      task('STOCK-001', 'Сверка остатков', 'Проверь остатки.', 'Готово.', luna, 2150),
      task('STOCK-002', 'Новые поставки', 'Проверь поставки.', 'Готово.', sol, 5120),
    ]),
    project('docs', 'Документация', [
      task('DOCS-001', 'Справка для курьеров', 'Проверь текст.', 'Готово.', luna),
    ]),
  ] }
  window.__TAURI__ = { event: { listen() {} }, core: { Channel: class {}, invoke: async (cmd, d) => {
    switch (cmd) {
      case 'load_state': return sessionStorage.saved ? JSON.parse(sessionStorage.saved) : structuredClone(data)
      case 'editor_dirty': host.dirty=d.dirty;return
      case 'save_state': sessionStorage.saved = JSON.stringify(d.data); return
      case 'inspect': return { auth: 'chatgpt', models: [sol, luna, astra], limits: { usedPercent: 32, windowDurationMins: 10080 } }
      case 'git_info': return null
      case 'access_grant': return d.enable
      case 'estimate_tokens': return Math.ceil(d.text.length / 3)
      case 'launch': {
        const n = host.launches.push(structuredClone(d.req))
        const thread = 'thread-' + n
        d.events.onmessage({kind: 'thread', thread})
        return {thread, text: 'Готово', tokens: 130}
      }
      case 'graph_refresh': return { ready: true, nodes: 48, files: 14, hits: [] }
      case 'list_skills': return []
      case 'memory_find': return { hits: [], graph: { hits: [] } }
      case 'transcript_save': host.exports.push(d.data); return true
      case 'server_password':
        if(d.op==='set'&&(!d.password||d.profile.password))throw Error('Missing input')
        ;(host.vault??=[]).push([d.op,d.profile.sudoId])
        return
      case 'server_io':
        host.calls.push(structuredClone(d))
        if (host.fail) throw new Error(host.fail)
        switch (d.action.op) {
          case 'list': return { names: ['hello.txt', 'src', 'public', 'nginx.conf', 'Dockerfile', 'README.md'], dirs:['src','public'] }
          case 'read': return { text: d.action.path.endsWith('README.md') ? '# Документация стенда\n\n![Логотип](logo.png)' : 'Проверка доставки\r\n\r\nЧасовой пояс — Москва\r\nНачало приёма заказов — 09:00\r\n', version: host.version }
          case 'save': host.version = 'b'.repeat(64); return { version: host.version }
          case 'exec': return { text: d.profile.user==='root'?'/root\n':'ok\npassword=fixture-output-42' }
        }
        throw new Error('Unsupported server operation')
      default: host.unexpected.push(cmd); throw new Error('Unexpected ' + cmd)
    }
  } } }
})
const click = cmd => page.locator('[data-do="' + cmd + '"]:visible').first().click()
const calls = () => page.evaluate(() => host.calls)
const setFailure = text => page.evaluate(x => { host.fail = x }, text)
const saved = () => page.evaluate(() => JSON.parse(sessionStorage.saved))
const shot = async name => {
  if (!process.env.SHOTS) return
  await page.locator('#toast.visible').waitFor({ state: 'hidden' })
  await mkdir(resolve(process.env.SHOTS), { recursive: true })
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: resolve(process.env.SHOTS, name + '.png'), animations: 'disabled' })
}
try {
  await page.goto(pathToFileURL(resolve(process.env.HERNESS_TEST_DIST || 'dist', 'index.html')).href)
  await page.locator('.status.done').waitFor()
  await shot('workspace')
  await click('insights')
  await page.locator('.insight-overview').waitFor()
  const metrics = await page.locator('.insight-overview strong').allTextContents()
  assert.deepEqual(metrics.map(x => Number(x.replace(/\s/g, ''))), [3, 6, 21350])
  const breakdown = await page.locator('.insight-row strong').allTextContents()
  assert.deepEqual(breakdown.map(x => x.replace(/\s/g, '')), ['14080', '7270', '—', '9350', '9320', '2680'])
  assert.ok((await page.locator('.insight-note').innerText()).includes('5 из 6'))
  await shot('insights')
  await click('close')
  await click('servers')
  await page.locator('#srv-name').waitFor()
  assert.ok(await page.locator('.srv-rail').isHidden())
  await page.selectOption('#srv-kind','ftp')
  assert.equal(await page.inputValue('#srv-port'),'21')
  assert.ok(await page.locator('#srv-user').isHidden())
  assert.ok(await page.locator('#srv-agents').isHidden())
  await page.selectOption('#srv-kind','ssh')
  assert.equal(await page.inputValue('#srv-port'),'22')
  await page.fill('#srv-name', 'Тестовый стенд')
  await page.fill('#srv-host', 'stage.example.test')
  await page.fill('#srv-user', 'deploy')
  await page.fill('#srv-port', '2222')
  await page.fill('#srv-dir', '/srv/shop')
  assert.equal(await page.isChecked('#srv-agents'), false)
  assert.equal(await page.locator('dialog input[type="password"]').count(), 0)
  await page.fill('#srv-host', 'username:password@example.test')
  await page.click('#srv-store')
  await page.locator('#servers [role=status]:not(:empty)').waitFor()
  assert.equal(await page.locator('#srv-host').getAttribute('aria-invalid'),'true')
  assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.saved || '{}').projects?.[0]?.servers?.length || 0), 0)
  await page.fill('#srv-host', 'stage.example.test')
  await page.check('#srv-agents')
  await page.keyboard.press('Escape')
  await page.click('#srv-no')
  assert.equal(await page.inputValue('#srv-user'),'deploy')
  await page.click('#srv-back')
  await click('servers')
  await page.fill('#srv-name', 'Тестовый стенд')
  await page.fill('#srv-host', 'stage.example.test')
  await page.fill('#srv-user', 'deploy')
  await page.fill('#srv-port', '2222')
  await page.fill('#srv-dir', '/srv/shop')
  await page.check('#srv-agents')
  await shot('server-profile')
  await page.click('#srv-store')
  await page.locator('.srv-connect').first().waitFor()
  await page.waitForFunction(() => JSON.parse(sessionStorage.saved || '{}').projects?.[0]?.servers?.length)
  const before = await saved()
  const [profile] = before.projects[0].servers
  assert.equal(profile.protocol, 'ssh')
  assert.equal(profile.name, 'Тестовый стенд')
  assert.equal(profile.host, 'stage.example.test')
  assert.equal(profile.user, 'deploy')
  assert.equal(profile.port, 2222)
  assert.equal(profile.dir, '/srv/shop')
  assert.equal(profile.agents, true)
  assert.deepEqual(before.projects[1].servers ?? [], [])
  await page.fill('#srv-filter', 'unknown')
  assert.equal(await page.locator('.srv-entry').count(),0)
  await page.fill('#srv-filter', 'STAGE.EXAMPLE')
  assert.equal(await page.locator('.srv-entry').count(),1)
  await page.fill('#srv-filter', '')
  await shot('server-manager')
  await page.click('#srv-add')
  await page.fill('#srv-name','Второй сервер')
  await page.fill('#srv-host','assets.example.test')
  await page.selectOption('#srv-kind','ftps')
  await page.click('#srv-store')
  await page.waitForFunction(() => JSON.parse(sessionStorage.saved).projects[0].servers.length===2)
  await page.locator('.srv-pick',{hasText:'Второй сервер'}).click()
  assert.equal(await page.inputValue('#srv-kind'),'ftps')
  await page.click('#srv-delete')
  await page.click('#srv-no')
  assert.equal((await saved()).projects[0].servers.length,2)
  await page.click('#srv-delete')
  await page.click('#srv-yes')
  await page.waitForFunction(() => JSON.parse(sessionStorage.saved).projects[0].servers.length===1)
  assert.deepEqual((await saved()).projects[0].servers,[profile])
  await page.setViewportSize({width:320,height:680})
  await page.locator('.srv-pick').click()
  assert.ok(await page.locator('#srv-open').isVisible())
  assert.ok(await page.locator('#modal .content').evaluate(e=>e.scrollWidth<=e.clientWidth+1))
  await page.click('#srv-back')
  assert.ok(await page.locator('#srv-filter').isVisible())
  assert.deepEqual(await calls(), [])
  await page.setViewportSize({width:1376,height:1000})
  await page.reload()
  await click('servers')
  await page.locator('.srv-connect').first().click()
  await page.locator('#srv-path').waitFor()
  assert.equal(await page.locator('#servers [id="srv-list"]').count(), 1)
  await page.locator('#srv-list .srv-name', { hasText: 'hello.txt' }).click()
  assert.equal(await page.inputValue('#srv-path'), '/srv/shop/hello.txt')
  const view=page.locator('#srv-editor .cm-content')
  await view.getByText('09:00',{exact:false}).first().waitFor()
  const fileText=()=>view.locator('.cm-line').allTextContents().then(lines=>lines.join('\n'))
  await shot('server-file')
  const edited = 'Проверка доставки\nНачало приёма заказов — 08:00\n'
  await view.click()
  await view.press(process.platform==='darwin'?'Meta+a':'Control+a')
  await page.keyboard.insertText(edited)
  await page.keyboard.press('Escape')
  await page.click('#srv-cancel')
  assert.equal(await fileText(), edited)
  await setFailure('Файл изменился на сервере')
  await page.click('#srv-save')
  await page.click('#srv-confirm')
  await page.getByText('Файл изменился на сервере', {exact:false}).first().waitFor()
  assert.equal(await fileText(), edited)
  await setFailure('')
  await page.click('#srv-save')
  await page.click('#srv-confirm')
  await page.waitForFunction(() => host.version[0] === 'b')
  const save = (await calls()).at(-1)
  assert.equal(save.action.op, 'save')
  assert.equal(save.action.version, 'a'.repeat(64))
  assert.equal(save.action.text, edited.replace(/\n/g, '\r\n'))
  assert.equal(save.action.path, '/srv/shop/hello.txt')
  assert.equal(save.cwd, '/mock/shop')
  assert.deepEqual(save.profile, profile)
  assert.deepEqual((await calls()).map(x => x.action.op), ['list', 'read', 'save', 'save'])
  assert.deepEqual(Object.keys(save.profile).sort(), ['agents', 'dir', 'host', 'name', 'port', 'protocol', 'user'])
  await page.click('#srv-root')
  await page.click('#srv-cancel')
  assert.equal((await calls()).length, 4)
  await page.click('#srv-root')
  assert.equal((await calls()).length, 4)
  await page.click('#srv-confirm')
  await page.locator('#srv-editor .cm-content[contenteditable=false]').waitFor()
  assert.equal((await calls()).at(-1).action.root, true)
  assert.ok(await page.locator('#srv-save').isHidden())
  await page.fill('#srv-cmd', 'pwd')
  await page.click('#srv-run')
  await page.waitForFunction(() => host.calls.at(-1)?.action.op === 'exec')
  assert.equal((await calls()).at(-1).action.text, 'pwd')
  assert.match(await page.innerText('#srv-output'), /fixture-output-42/)
  const countBefore = (await calls()).length
  await page.locator('#srv-list .srv-name', { hasText: 'README.md' }).click()
  await page.locator('.desk-markdown h1', { hasText:'Документация стенда' }).waitFor()
  await page.locator('.desk-markdown .md-missing-image').waitFor()
  assert.equal((await calls()).length, countBefore + 1)
  assert.equal((await calls()).at(-1).action.root, false)
  await page.click('.desk-back')
  await page.locator('.srv-connect').waitFor()
  await click('close')
  await click('more')
  await click('export-chat')
  await page.waitForFunction(() => host.exports.length === 1)
  const [md] = await page.evaluate(() => host.exports)
  assert.ok(md.startsWith('# Расчёт срока доставки\n'))
  assert.match(md, /Проверь, как учитываются/)
  assert.match(md, /Обновил расчёт/)
  assert.doesNotMatch(md, /stage\.example\.test|\/mock\/|password|fixture-output-42/)
  assert.doesNotMatch(JSON.stringify(await saved()), /password|fixture-output-42/)
  async function launch(full, direct = false) {
    await click('new')
    if (direct) {
      await click('mode')
      await click('modeSet:direct')
      await click('direct-save')
    }
    if (full) {
      await click('access')
      await click('permit:full')
    }
    const current = await page.evaluate(() => host.launches.length)
    await page.fill('#input', 'Опиши устройство проекта')
    await page.press('#input', 'Enter')
    await page.waitForFunction(count => host.launches.length > count, current)
    await page.locator('.status.done').waitFor()
    return page.evaluate(() => host.launches.at(-1))
  }
  const ordinary = await launch(false)
  assert.equal(ordinary.access, 'project')
  assert.doesNotMatch(ordinary.prompt, /stage\.example\.test/)
  const allowed = await launch(true)
  assert.equal(allowed.access, 'full')
  assert.match(allowed.prompt, /deploy@stage\.example\.test/)
  assert.match(allowed.prompt, /2222/)
  assert.match(allowed.prompt, /\/srv\/shop/)
  assert.doesNotMatch(allowed.prompt, /password|fixture-output-42/)
  // A saved root profile uses its own account for all ordinary operations.
  // Keep the separate "От root" mode on a regular profile read-only.
  await click('servers')
  await page.locator('.srv-pick').click()
  assert.equal(await page.isChecked('#srv-agents'),true)
  await page.fill('#srv-user','root@other')
  await page.click('#srv-store')
  assert.equal(await page.getAttribute('#srv-user','aria-invalid'),'true')
  await page.fill('#srv-user','root')
  assert.equal(await page.isChecked('#srv-agents'),false)
  assert.match(await page.innerText('#srv-help'),/от root/)
  await page.fill('#srv-dir','/var/www')
  await page.click('#srv-open')
  await page.locator('.desk-root').waitFor()
  assert.equal(await page.locator('#srv-root').count(),0)
  assert.equal((await saved()).projects[0].servers[0].user,'root')
  assert.equal((await calls()).at(-1).profile.user,'root')
  assert.equal((await calls()).at(-1).action.path,'/var/www')
  await page.locator('#srv-list .srv-name', { hasText: 'hello.txt' }).click()
  await page.locator('#srv-editor .cm-content[contenteditable=true]').waitFor()
  assert.equal((await calls()).at(-1).action.root,false)
  await page.locator('#srv-editor .cm-content').press('End')
  await page.keyboard.insertText('!')
  await page.click('#srv-save')
  assert.match(await page.locator('dialog[open]').innerText(),/root@stage\.example\.test/)
  await page.click('#srv-confirm')
  await page.waitForFunction(()=>host.calls.at(-1)?.action.op==='save')
  assert.equal((await calls()).at(-1).profile.user,'root')
  await page.fill('#srv-cmd','pwd')
  await page.click('#srv-run')
  await page.waitForFunction(()=>host.calls.at(-1)?.action.op==='exec')
  assert.equal((await calls()).at(-1).profile.user,'root')
  await page.locator('#srv-output').getByText('/root',{exact:false}).first().waitFor()
  await shot('root-workspace')
  await page.click('.desk-back')
  await click('close')
  assert.doesNotMatch((await launch(true)).prompt,/root@stage\.example\.test/)
  await click('servers')
  await page.check('#srv-agents')
  assert.equal(await page.isChecked('#srv-phone'),false)
  await shot('root-profile')
  await page.check('#srv-phone')
  await page.check('#srv-sudo-terminal')
  await page.check('#srv-sudo-agents')
  await page.click('#srv-store')
  assert.equal(await page.getAttribute('#srv-sudo-password','aria-invalid'),'true')
  await page.fill('#srv-sudo-password','form-fixture-value')
  await shot('root-opt-in')
  await page.click('#srv-store')
  await page.waitForFunction(()=>JSON.parse(sessionStorage.saved).projects[0].servers[0].agents)
  await click('close')
  const server=(await saved()).projects[0].servers[0]
  assert.ok(server.phone&&server.sudoAgents&&server.sudoTerminal&&/^[a-f0-9]{32}$/.test(server.sudoId))
  assert.deepEqual(await page.evaluate(()=>host.vault),[['set',server.sudoId]])
  const elevated=await launch(true)
  assert.match(elevated.prompt,/root@stage\.example\.test/)
  assert.match(elevated.prompt,/herness_sudo/)
  assert.deepEqual(elevated.sshSudo,[server.sudoId])
  assert.doesNotMatch(JSON.stringify([await saved(),elevated]),/form-fixture-value/)
  assert.doesNotMatch((await launch(false)).prompt,/root@stage\.example\.test/)
  await click('servers')
  await page.click('#srv-add')
  await page.fill('#srv-name','Файлы стенда')
  await page.fill('#srv-host','assets.example.test')
  await page.selectOption('#srv-kind','sftp')
  await page.fill('#srv-user',' root ')
  await page.click('#srv-store')
  await page.waitForFunction(()=>JSON.parse(sessionStorage.saved).projects[0].servers.length===2)
  assert.equal((await saved()).projects[0].servers[1].agents,false)
  await page.reload()
  await click('servers')
  await page.locator('.srv-connect').nth(1).click()
  await page.locator('.desk-root').waitFor()
  await page.locator('#srv-list .srv-name').first().waitFor()
  assert.equal((await calls()).at(-1).profile.user,'root')
  assert.equal((await calls()).at(-1).profile.protocol,'sftp')
  assert.equal(await page.locator('#srv-root,#srv-cmd').count(),0)
  await page.click('.desk-back')
  await click('close')
  const direct = await launch(true, true)
  assert.equal(direct.access, 'full')
  assert.equal(direct.sshSudo,undefined)
  await click('servers')
  await page.locator('.srv-pick').first().click()
  await page.click('#srv-sudo-remove')
  await page.click('#srv-store')
  await page.waitForFunction(()=>host.vault?.at(-1)?.[0]==='remove')
  assert.deepEqual(await page.evaluate(()=>host.vault.at(-1)),['remove',server.sudoId])
  assert.equal((await saved()).projects[0].servers[0].sudoId,undefined)
  await click('close')
  assert.equal(direct.prompt, 'Опиши устройство проекта')
  assert.deepEqual(await page.evaluate(() => host.unexpected), [])
  assert.deepEqual(errors, [])
  console.log('SSH/SFTP root profiles, scoped access, conflict, save, command, summary and export passed')
} catch (error) {
  console.error(errors)
  console.error((await page.locator('body').innerText()).slice(-650))
  throw error
} finally {
  await browser.close()
}
