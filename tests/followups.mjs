import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850},locale:'ru-RU'})
page.setDefaultTimeout(5000)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
await page.addInitScript(()=>{
 const fixture={pid:'local',mode:'auto',projects:[
  {id:'local',code:'QA',counter:0,name:'Магазин',cwd:'/fixture/shop',tasks:[],memo:[],pinned:[]}
 ]}
 const h=window.host={runs:[],unexpected:[],finish(error=false){
  const job=h.active
  h.active=null
  if(error)job.reject(Error('Прервано'))
  else job.resolve({text:'Результат '+h.runs.length,thread:job.thread,tokens:123,observations:[]})
 }}
 const graph={ready:true,version:'0.9.61',updated:1797800000,files:10,nodes:100,edges:200,skipped:0,hits:[]}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return JSON.parse(sessionStorage.saved||'null')||fixture
   case 'save_state':sessionStorage.saved=JSON.stringify(d.data);return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:23},models:['gpt-6.2-sol','gpt-6.3-astra','gpt-6-luna','gpt-6.1-terra']}
   case 'list_skills':return []
   case 'graph_refresh':return graph
   case 'memory_find':return {hits:[],total:0,count:0,next:null,graph,semantic:{state:'ready',indexed:0,total:0}}
   case 'estimate_tokens':return Math.ceil(d.text.length/3)
   case 'choose_attachments':return [{id:'test-file',name:'Данные.txt',kind:'text',size:24,text:'transient-attachment-only'}]
   case 'stop':
    if(h.active.runId!==d.runId)throw Error('Incorrect stop target')
    h.finish(true);return
   case 'launch':{
    if(h.active)throw Error('Concurrent launches in one project')
    h.runs.push({id:d.id,role:d.agentRole,runId:d.runId,...structuredClone(d.req)})
    // The session becomes known only when the worker completes.
    const thread=d.req.thread||'thread-'+h.runs.length
    return new Promise((resolve,reject)=>{h.active={resolve,reject,thread,runId:d.runId}})
   }
   default:h.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})

const loc=s=>page.locator(s)
const input=loc('#input')
const click=async cmd=>(await loc('dialog[open]').isVisible()?loc('dialog[open]'):page).locator('[data-do="'+cmd+'"]:visible').first().click()
const send=async text=>{if(text!==undefined)await input.fill(text);await input.press('Enter')}
const mode=async value=>{await click('mode');await click('modeSet:'+value)}
const wait=n=>page.waitForFunction(n=>window.host.runs.length===n&&!!window.host.active,n)
const runs=()=>page.evaluate(()=>host.runs)
const finish=async(error=false)=>page.evaluate(error=>host.finish(error),error)
const task=()=>page.evaluate(()=>JSON.parse(sessionStorage.saved).projects[0].tasks.find(t=>t.id==='QA-001'))
const shot=async label=>{if(process.env.SHOTS)await page.screenshot({path:resolve(process.env.SHOTS,'followups-'+label+'.png'),animations:'disabled'})}
const item=n=>loc('.followup').nth(n)
const queue=async(text,n)=>{await send(text);await item(n-1).waitFor();assert.equal(await input.inputValue(),'')}
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await send('Изучи структуру проекта')
 await wait(1)
 await mode('deep')
 const next='Проверь результаты и исправь обработчик'
 await input.fill(next)
 await click('context')
 assert.equal(await loc('#ctx-fresh').isChecked(),false)
 await click('ctx-send')
 await item(0).waitFor()
 await click('new')
 await mode('eco')
 await send('Подготовь список тестов')
 await loc('.queue-card').filter({hasText:'В очереди · 2'}).waitFor()
 await click('task:QA-001')
 await click('attach-pick')
 await queue('Проверь данные из файла',2)
 await queue('Убери из очереди',3)
 await item(2).locator('[data-do^="followup-delete"]').click()
 await click('close')
 assert.equal(await loc('.followup').count(),3)
 await item(2).locator('[data-do^="followup-delete"]').click()
 await loc('dialog[open] [data-do^="followup-remove"]').click()
 assert.equal(await loc('.followup').count(),2)
 const draft='Покажи список изменённых файлов'
 await input.fill(draft)
 assert.equal(await loc('.followup').count(),2)
 assert.equal((await runs()).length,1)
 const active=await task()
 assert.equal(active.state,'active')
 assert.equal(active.messages.length,1)
 assert.deepEqual(active.followups.map(q=>[q.seq,q.mode,q.access]),[[1,'deep','project'],[3,'eco','project']])
 assert.doesNotMatch(JSON.stringify(active),/transient-attachment-only|Текущий запрос пользователя/)
 await shot('queue')
 await page.setViewportSize({width:760,height:590})
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),760)
 await shot('compact')
 await page.setViewportSize({width:1340,height:850})
 await item(1).locator('.followup-edit').click()
 assert.equal(await input.inputValue(),draft)
 assert.equal(await loc('.followup').count(),2)
 await click('board')
 assert.deepEqual(await loc('.column').first().locator('.ticket').evaluateAll(rows=>rows.map(r=>r.dataset.do)),['task:QA-001','task:QA-002','task:QA-001'])
 await click('chat')
 await finish();await wait(2)
 assert.equal((await runs())[1].thread,'thread-1')
 assert.ok((await runs())[1].prompt.includes(next))
 await finish();await wait(3)
 assert.match((await runs())[2].prompt,/Результат 2/)
 await finish();await wait(4)
 await finish();await wait(5)
 const first=await runs()
 assert.deepEqual(first.map(r=>[r.id,r.role,r.access]),[
  ['QA-001','work','project'],['QA-001','work','project'],['QA-001','review','read'],
  ['QA-002','work','project'],['QA-001','work','project']
 ])
 assert.equal(first[4].thread,'thread-1')
 assert.equal(first[4].effort,'low')
 assert.match(first[4].prompt,/transient-attachment-only/)
 assert.equal(new Set(first.map(r=>r.runId)).size,5)
 await finish();await loc('.status.done').waitFor()
 assert.equal(await input.inputValue(),draft)
 assert.equal((await task()).followups,undefined)
 assert.equal(await loc('.user-msg').count(),3)

 // A confirmed team continues the same chat. No later request may split its stages.
 await send()
 await wait(6)
 await mode('team')
 await send('Добавь API статуса заказа, обнови интерфейс оплаты и проверь тесты.')
 await loc('#team-editor').waitFor()
 await click('ctx-send')
 await item(0).waitFor()
 await mode('auto')
 await queue('Продолжай',2)
 for(let n=7;n<=10;n++){await finish();await wait(n)}
 const team=(await runs()).slice(6)
 assert.deepEqual(team.map(s=>s.id),Array(4).fill('QA-001'))
 assert.deepEqual(team.map(s=>s.role),['work','work','verify','work'])
 assert.deepEqual(team.map(s=>s.thread),['thread-1',null,null,'thread-1'])

 // Stop leaves queued messages paused. Retry and editing never clobber an unsent draft.
 await queue('Отложенное сообщение',1)
 await queue('Ещё одно сообщение',2)
 await input.fill(draft)
 await click('stop')
 await loc('.status.paused').waitFor()
 assert.equal(await loc('.followup.paused').count(),2)
 assert.equal((await runs()).length,10)
 await shot('paused')
 await click('retry')
 assert.equal(await input.inputValue(),draft)
 await item(0).locator('.followup-edit').click()
 assert.equal(await input.inputValue(),draft)
 await input.fill('')
 await item(0).locator('.followup-edit').click()
 assert.equal(await input.inputValue(),'Отложенное сообщение')
 await send();await wait(11)
 await queue('После ошибки',2)
 await finish(true)
 await loc('.status.error').waitFor()
 assert.equal(await loc('.followup.paused').count(),2)
 assert.equal((await runs()).length,11)

 // An interrupted app must not send requests or persist attachment contents.
 await send('Ещё одна проверка')
 await wait(12)
 await click('attach-pick')
 await queue('Проверь вложение после проверки',3)
 await page.reload()
 await loc('.status.paused').waitFor()
 assert.equal(await loc('.followup.paused').count(),3)
 assert.equal((await runs()).length,0)
 assert.doesNotMatch(JSON.stringify(await task()),/transient-attachment-only/)
 await item(2).locator('summary').click()
 assert.match(await item(2).innerText(),/Прикрепи файлы заново/)
 await item(2).locator('.followup-edit').click()
 assert.equal(await input.inputValue(),'Проверь вложение после проверки')
 assert.equal(await loc('.attach-chip').count(),0)

 // A queued fresh session must replace the old thread for the following
 // confirmed message, even if both previews were opened before dispatch.
 await send('Проверка после перезапуска')
 await wait(1)
 await click('attach-pick')
 await queue('Проверь приложение',3)
 await item(2).locator('.followup-edit').click()
 assert.equal(await input.inputValue(),'Проверь приложение')
 assert.equal(await loc('.attach-chip').count(),1)
 await click('attach-remove:0')
 await input.fill('С новой сессии')
 await click('context');await click('ctx-only');await click('ctx-send')
 await item(2).waitFor()
 await input.fill('Следом за новой сессией')
 await click('context');await click('ctx-send')
 await item(3).waitFor()
 await finish();await wait(2)
 await finish();await wait(3)
 const restarted=await runs()
 assert.deepEqual(restarted.map(r=>r.thread),['thread-1',null,'thread-2'])
 assert.equal(restarted[1].memory,false)
 assert.equal(restarted[2].memory,false)
 await finish();await loc('.status.done').waitFor()
 assert.equal(await loc('.followup.paused').count(),2)
 assert.deepEqual(await page.evaluate(()=>window.host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Same-chat FIFO, retained session, review, team, withdrawal, pause, draft and recovery: passed')
}catch(e){
 console.error(errors,(await loc('body').innerText()).slice(-1400))
 throw e
}finally{await browser.close()}
