import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850}})
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
page.setDefaultTimeout(2500)
await page.addInitScript(()=>{
 let transfer=''
 window.inspections=0
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(n,d)=>{
 switch(n){
 case 'inspect':window.inspections++;return {auth:'chatgpt',limits:{usedPercent:36,windowDurationMins:10080},models:['gpt-6.2-sol','gpt-6.3-astra','gpt-6-luna','gpt-6.1-terra'],
 modelInfo:[{id:'gpt-6.2-sol',description:'Fast model for coding'},{id:'gpt-6.3-astra',description:'Our most capable model',isDefault:true},
 {id:'gpt-6-luna',description:'Fast model for easier tasks'},{id:'gpt-6.1-terra',description:'Visual understanding'}]}
 case 'load_state':return JSON.parse(sessionStorage.getItem('saved')||'{}')
 case 'save_state':sessionStorage.setItem('saved',JSON.stringify(d.data));return
 case 'list_skills':return ['test-driven-development']
 case 'choose_folder':return {name:'Sample',cwd:'/tmp/Sample'}
 case 'access_grant':return d.enable
 case 'git_info':return null
 case 'portable_save':transfer=d.data;return true
 case 'portable_open':return transfer
 case 'launch':
  const r=d.req
  if(r.thread&&r.thread!=='session')throw Error('wrong id')
  d.events.onmessage({kind:'thread',thread:'session',reused:!!r.thread})
  d.events.onmessage({kind:'delta',text:'частичный ответ'})
  return {thread:'session',limitUpdate:r.thread?{secondaryUsedPercent:48}:{usedPercent:42},text:'**Готово** · '+r.model+' · '+r.access+' · '+(r.thread?'продолжение':'старт')+' '+(r.prompt.includes('Тестовая запись')?'память':'')+'\n<img src=x onerror=alert(1)>',tokens:100}
 default:throw Error(n)
 }
 }}}
})
const click=async cmd=>(await page.locator('dialog').isVisible()?page.locator('dialog'):page).locator('[data-do="'+cmd+'"]:visible').first().click()
const send=async txt=>{await page.fill('#input',txt);await page.press('#input','Enter');await page.locator('.status.done').waitFor()}
const has=async s=>assert((await page.locator('body').innerText()).includes(s),s)
const snap=async s=>{if(process.env.SHOTS)await page.screenshot({path:resolve(process.env.SHOTS,s+'.png')})}
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await page.locator('.welcome').waitFor();await snap('start')
 assert.match(await page.locator('.app-version').innerText(),/^\d+\.\d+\.\d+$/)
 await click('folder');await snap('project')
 await click('memory');await click('note')
 await page.fill('#memo-title','правило');await page.fill('#memo-text','Тестовая запись');await page.check('#pin')
 await click('storeNote:');await click('close')
 await send('Проверь оплату в проекте и добавь тесты');await has('Ревью')
 await has('gpt-6.3-astra · project · старт память')
 assert.equal(await page.locator('img').count(),0)
 assert.equal(await page.evaluate(()=>window.inspections),1)
 assert.match(await page.locator('#quota').innerText(),/58%/)
 await send('Продолжай работу')
 assert.equal(await page.evaluate(()=>window.inspections),1)
 assert.match(await page.locator('#quota').innerText(),/52%/)
 await click('log');await has('продолжение в том же процессе');await click('close')
 await page.reload();await page.locator('.status.done').waitFor()
 await click('access');await click('permit:read');await send('Продолжай работу');await has('read · продолжение')
 await click('portable-open');await click('portable-task');await click('portable-save')
 await click('portable-open');await click('portable-import');await click('portable-accept')
 await has('Только чтение')
 await click('mode');await click('modeSet:deep');await send('Проверь ещё раз');await has('Ревью')
 await snap('review')
 await click('new');await click('access');await click('permit:full');await send('Покажи кратко структуру');await has('full · старт')
 assert.equal(await page.locator('.warning-bar').count(),0)
 await click('mode');await click('modeSet:eco');await click('access');await click('permit:read')
 await page.fill('#input','Новая задача исправь оплату')
 await page.press('#input','Enter')
 await click('confirmSend:new')
 await page.locator('.status.done').waitFor()
 await has('read · старт')
 assert.equal(await page.locator('.agent-name').count(),1)
 await click('board');await snap('tasks')
 await click('task:SAMP-001')
 await click('skills');await click('pinSkill:test-driven-development');await click('close')
 await click('route');await has('Выбранные навыки')
 assert.deepEqual(errors,[])
 console.log('Desktop interface with simulated host: passed')
} catch(err){console.error(errors);console.log((await page.locator('body').innerText()).slice(-800));throw err}
finally{await browser.close()}
