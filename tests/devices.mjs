import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const url=pathToFileURL(resolve('Herness.html')).href
const issues=[]
async function check(width,height){
 const page=await browser.newPage({viewport:{width,height}, reducedMotion:'reduce'})
 page.setDefaultTimeout(2800)
 page.on('pageerror',e=>issues.push(e.message))
 page.on('console',m=>{if(['warning','error'].includes(m.type()))issues.push(m.text())})
 page.on('request',r=>{if(r.url().startsWith('http'))issues.push('external request')})
 await page.goto(url)
 const click=async cmd=>{
  const root=await page.locator('dialog').isVisible()?page.locator('dialog'):page
  await root.locator('[data-do="'+cmd+'"]:visible').first().click()
 }
 const shot=async label=>{
  const clipped=await page.evaluate(()=>Array.from(document.querySelectorAll('body, main, .chat, .inner,.write, .compose, dialog[open],.right,.left')).filter(n=>n.scrollWidth>n.clientWidth+1).map(n=>n.className||n.tagName))
  assert.deepEqual(clipped,[],label+' @ '+width)
  if(process.env.SHOTS)await page.screenshot({path:join(process.env.SHOTS,label+width+'.png')})
 }
 const has=async text=>assert((await page.locator('body').innerText()).includes(text),text)
 const access=async name=>assert.equal(await page.locator('.access').getAttribute('aria-label'),'Доступ · '+name)
 const machine=async name=>assert.equal(await page.locator('.machine').getAttribute('aria-label'),'Устройства · '+name)
 const send=async txt=>{await page.fill('#input',txt);await page.press('#input','Enter')}
 await machine('MacBook');await access('Рабочая папка')
 await shot('home')
 await click('access');await shot('access')
 await click('permit:full');await shot('confirm')
 await click('access');await click('close');await access('Рабочая папка')
 await click('access');await click('permit:full');await click('grant');await access('Полный доступ')
 await shot('granted')
 await page.reload();await access('Рабочая папка')
 await click('access');await click('permit:full');await click('grant')
 await click('devices');await shot('devices');await click('transfer');await shot('handoff')
 await click('close');await machine('MacBook');await access('Полный доступ')
 await click('devices');await click('transfer');await click('move');await machine('Windows PC');await access('Рабочая папка')
 await click('devices');await click('remote');await click('startTest');await has('Все проверки прошли');await click('close');await machine('Windows PC')
 await send('Добавь тест для оплаты');await has('Результат устарел')
 await click('devices');await click('connect');await click('remote');await has('Запуск не подтверждён')
 await click('connect');await click('transfer');await click('move');await machine('MacBook')
 await click('access');await click('permit:read');await access('Только чтение')
 await click('devices');await click('remote');await has('Нужна запись');await click('close')
 await click('devices');await click('transfer');await click('move');await access('Только чтение')
 await page.keyboard.press('Alt+n')
 await click('devices');await click('setMachine');await click('access');await click('permit:full');await click('grant')
 await send('Проверить фильтры на телефоне');await access('Полный доступ');await machine('Windows PC')
 await click('finish');await access('Рабочая папка')
 await page.keyboard.press('Alt+n');await machine('MacBook')
 await click('access');await click('permit:read');await send('Проанализируй каталог');await access('Только чтение');await click('finish');await has('Файлы не изменены.')
 await page.close()
 console.log('OK '+width+'×'+height)
}
try{
 await Promise.all([[1440,900],[1024,768],[390,844],[320,680]].map(v=>check(...v)))
 assert.deepEqual(issues,[])
}finally{await browser.close()}
