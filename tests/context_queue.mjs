import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850},locale:'ru-RU',timezoneId:'Europe/Stockholm'})
const errors=[]
page.setDefaultTimeout(5000)
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})

await page.addInitScript(()=>{
 const host=window.host={runs:[],snippets:[],snapshots:[],unexpected:[]}
 const task=(id,title,question,answer)=>({
  id,title,thread:'session-'+id,state:'done',access:'project',log:[],messages:[
   {role:'user',text:question,time:'21.12.26, 13:15'},
   {role:'assistant',text:answer,time:'21.12.26, 13:18',model:'gpt-6.2-sol'}
  ]
 })
 const active=task('BS-043','Остатки на складе','Как учитываем товары в резерве?',
  'Склад возвращает доступный остаток за вычетом активных резервов.')
 const next=task('BS-042','Повторная оплата','Что происходит после возврата из банка?',
  'Обработчик resumeCheckout запрашивает состояние платежа у банка.')
 next.tokens=730
 const previous=task('BS-040','Отправка чека','Когда отправляем чек покупателю?',
  'Очередь проверяет receiptDigest перед отправкой чека.')
 const box={id:'box',name:'DEMO SHOP',cwd:'/workspace/DEMO SHOP',code:'BS',counter:43,
  sel:active.id,tasks:[active,next,previous],pinned:[],memo:[
   {title:'Ключ операции',text:'Передаём operation_key при каждом запросе в банк.',pinned:true}
  ]}
 const fixture={pid:box.id,mode:'auto',projects:[box]}
 const graph={ready:true,version:'0.9.61',updated:Date.UTC(2026,11,21,15,45)/1000,
  files:384,nodes:2871,edges:6418,skipped:0,hits:[]}
 const node={label:'claimPayment',file:'src/payments/claim.ts',line:48,links:[
  {direction:'out',relation:'calls',label:'findAttempt',file:'src/payments/attempts.ts',line:19}
 ]}
 const hit={task:previous.id,title:previous.title,kind:'assistant',index:1,
  excerpt:previous.messages[1].text,time:previous.messages[1].time,similarity:.67}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  if(d?.cwd&&d.cwd!==box.cwd)throw Error('Incorrect project scope')
  switch(cmd){
   case 'load_state':return JSON.parse(sessionStorage.getItem('saved')||'null')||structuredClone(fixture)
   case 'save_state':{
    const snapshot=JSON.stringify(d.data)
    host.snapshots.push(snapshot)
    sessionStorage.setItem('saved',snapshot)
    return
   }
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36,windowDurationMins:10080},models:['gpt-6.2-sol','gpt-6.3-astra']}
   case 'list_skills':return []
   case 'graph_refresh':return graph
   case 'memory_find':{
    const relevant=d.exclude===next.id
    return structuredClone({hits:relevant?[hit]:[],total:7,count:relevant?1:0,next:null,
     graph:{...graph,hits:relevant?[node]:[]},semantic:{state:'ready',indexed:7,total:7}})
   }
   case 'estimate_tokens':return Math.ceil(d.text.length/3)
   case 'graph_snippet':
    host.snippets.push(structuredClone(d))
    if(host.stale)throw Error('Карта устарела')
    return {file:node.file,start:48,end:50,text:'export async function claimPayment(key: string) {\n  return db.lookupAttemptByKey(key)\n}'}
   case 'launch':{
    const thread=d.req.thread||'fresh-'+d.id
    host.runs.push({id:d.id,...structuredClone(d.req)})
    d.events.onmessage({kind:'thread',thread})
    if(d.id===active.id)await new Promise(resolve=>host.resume=resolve)
    return {thread,tokens:100,observations:[],text:d.id===active.id?'Сверил остатки.':'Проверил обработку повтора.'}
   }
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})

const modal=page.locator('dialog[open]')
const panel=modal.locator('#ctx-panel')
const click=async cmd=>(await modal.isVisible()?modal:page).locator('[data-do="'+cmd+'"]:visible').first().click()
const boxes=kind=>panel.locator('.ctx-item[data-kind="'+kind+'"] input[type=checkbox]')
const enter=async text=>{await page.fill('#input',text);await page.press('#input','Enter')}
const savedTask=()=>page.evaluate(()=>JSON.parse(sessionStorage.saved).projects[0].tasks.find(t=>t.id==='BS-042'))
const query='Проверь, как обрабатывается повторная оплата заказа.'
async function checkPersistence(preview){
 const snapshots=await page.evaluate(()=>window.host.snapshots)
 assert.ok(snapshots.length)
 for(const snapshot of snapshots){
  assert.doesNotMatch(snapshot,/lookupAttemptByKey|request_user_input|Ты работаешь в Herness/)
  assert.ok(!snapshot.includes(JSON.stringify(preview)))
 }
}

try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 // The first Enter runs immediately until preview by default is explicitly enabled.
 await enter('Сверь доступные остатки по складам.')
 await page.waitForFunction(()=>window.host.resume!=null)
 assert.equal(await modal.isVisible(),false)
 await click('task:BS-042')
 await page.locator('.queue-notice').waitFor()
 await page.fill('#input',query)
 await click('context')
 await panel.waitFor()
 const fresh=panel.locator('#ctx-fresh'),always=panel.locator('#ctx-always')
 assert.equal(await fresh.isChecked(),false)
 assert.equal(await always.isChecked(),false)
 await fresh.check()
 await boxes('archive').first().waitFor()
 const memory=boxes('memory').first()
 assert.equal(await memory.isChecked(),true)
 await memory.uncheck()
 await always.check()
 assert.equal(await fresh.isChecked(),true)
 assert.equal(await memory.isChecked(),false)
 await page.setViewportSize({width:760,height:590})
 await page.waitForFunction(()=>/\d/.test(document.querySelector('#ctx-size')?.textContent))
 assert.ok(await modal.evaluate(d=>d.scrollWidth<=d.clientWidth+1&&d.scrollHeight<=d.clientHeight+1))
 if(process.env.SHOTS)await page.screenshot({animations:'disabled',path:resolve(process.env.SHOTS,'context-compact.png')})
 await page.setViewportSize({width:1340,height:850})

 await click('ctx-snippet:0')
 const snippet=boxes('snippet').first()
 await snippet.waitFor()
 assert.equal(await snippet.isChecked(),false)
 await snippet.check()
 await click('ctx-prompt')
 const preview=await modal.locator('pre#ctx-raw').textContent()
 assert.match(preview,/lookupAttemptByKey/)
 assert.match(preview,/resumeCheckout/)
 assert.match(preview,/operation_key/)
 assert.doesNotMatch(preview,/receiptDigest/)
 await click('ctx-send')
 await page.locator('.queue-card').waitFor()
 await page.waitForFunction(()=>JSON.parse(sessionStorage.saved).projects[0].tasks.some(t=>t.id==='BS-042'&&t.pending))
 const queued=await savedTask()
 assert.equal(queued.state,'queued')
 assert.equal(queued.pending.text,query)
 assert.equal(queued.messages.length,2)
 assert.doesNotMatch(JSON.stringify(queued.pending),/lookupAttemptByKey|resumeCheckout|receiptDigest|operation_key|request_user_input/)
 assert.equal(await page.evaluate(()=>window.host.runs.length),1)
 await checkPersistence(preview)

 // Only a finished first job may release the queue. The selected context survives in memory.
 await page.evaluate(()=>window.host.resume())
 await page.locator('.status.done').waitFor()
 await page.waitForFunction(()=>JSON.parse(sessionStorage.saved).projects[0].tasks.some(t=>t.id==='BS-042'&&t.state==='done'&&t.messages.length===4))
 const runs=await page.evaluate(()=>window.host.runs)
 assert.deepEqual(runs.map(r=>r.id),['BS-043','BS-042'])
 assert.equal(runs[0].thread,'session-BS-043')
 assert.equal(runs[1].thread,null)
 assert.equal(runs[1].memory,false)
 assert.equal(runs[1].prompt,preview)
 const finished=await savedTask()
 assert.equal(finished.pending,undefined)
 assert.equal(finished.thread,'fresh-BS-042')
 assert.equal(finished.tokens,100)
 assert.equal(finished.closedTokens,730)
 assert.equal(finished.threadLookup,false)
 assert.equal(await page.evaluate(()=>window.host.snippets.length),2)
 assert.equal(finished.messages[2].text,query)
 await checkPersistence(preview)

 const followup='Покажи результаты проверки.'
 await enter(followup)
 await panel.waitFor()
 assert.equal(await always.isChecked(),true)
 assert.equal(await panel.locator('#ctx-lookup').isDisabled(),true)
 await fresh.check()
 assert.equal(await panel.locator('#ctx-lookup').isChecked(),true)
 assert.equal(await page.evaluate(()=>window.host.runs.length),2)
 await click('ctx-back')
 assert.equal(await page.inputValue('#input'),followup)
 assert.equal(await page.evaluate(()=>window.host.runs.length),2)
 // A changed file must fail before launch. The next attempt needs a new preview,
 // even with the project-wide option turned off.
 await click('context')
 await always.uncheck()
 await click('ctx-snippet:0')
 await snippet.check()
 await memory.uncheck()
 await page.evaluate(()=>window.host.stale=true)
 await click('ctx-send')
 await page.locator('.run-error').filter({hasText:'Карта устарела'}).waitFor()
 assert.equal(await page.evaluate(()=>window.host.runs.length),2)
 await page.reload()
 await page.locator('[data-do=retry]').waitFor()
 await click('retry')
 await page.press('#input','Enter')
 await panel.waitFor()
 assert.equal(await always.isChecked(),false)
 assert.equal(await page.evaluate(()=>window.host.runs.length),0)
 await click('ctx-back')
 assert.deepEqual(await page.evaluate(()=>window.host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Queued context, fresh session, transient snippets and opt-in preview: passed')
}catch(e){
 console.error(errors,(await page.locator('body').innerText()).slice(-1100))
 throw e
}finally{await browser.close()}
