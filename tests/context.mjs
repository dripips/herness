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
 const host=window.host={queries:[],estimates:[],snippets:[],runs:[],saves:[],unexpected:[]}
 const task=(id,title,time,question,answer,review)=>({
  id,title,state:'done',access:'project',log:[],messages:[
   {role:'user',text:question,time},
   {role:'assistant',model:'gpt-6.3-astra',text:answer,time},
   ...(review?[{role:'assistant',model:'gpt-6.2-sol',text:review,time,review:true}]:[])
  ]
 })
 const current=task('BS-043','Двойной запрос из корзины','21.12.26, 16:42',
  'Проверь повтор оплаты на странице CheckoutPage.',
  'После возврата из банка обработчик resumeCheckout может повторно вызвать оплату.')
 const payment=task('BS-042','Защита от двойной оплаты','21.12.26, 14:36',
  'Как связать повторный запрос с первой попыткой?',
  'Сохраняем attempt_id вместе с заказом. Повторный запрос возвращает тот же платёж.',
  'Проверил retryAfterTimeout. При потере ответа клиент повторяет запрос с прежним ключом.')
 const receipt=task('BS-039','Доставка чека','19.12.26, 11:15',
  'Почему покупатель получает два письма?',
  'После оплаты почтовая очередь проверяет ReceiptDigest перед отправкой чека.')
 const project={id:'box',name:'DEMO SHOP',cwd:'/workspace/DEMO SHOP',code:'BS',counter:43,
  sel:current.id,tasks:[current,payment,receipt],pinned:[],memo:[
   {title:'Ключ операции',text:'Для каждого заказа передаём operation_key в банк.',pinned:true},
   {title:'Срок брони',text:'Резерв при оплате заказа действует 15 минут. Срок задаёт reserveTTL.',pinned:false}
  ]}
 const fixture={pid:'box',mode:'deep',projects:[project]}
 const hit=(t,index,similarity)=>{
  const m=t.messages[index]
  return {task:t.id,title:t.title,kind:m.review?'review':'assistant',index,excerpt:m.text,time:m.time,similarity}
 }
 const hits=[hit(payment,1,.84),hit(payment,2,.77),hit(receipt,1,.61)]
 hits[0].outcome={task:payment.id,title:payment.title,kind:'assistant',index:1,summary:hits[0].excerpt,
  decisions:[{text:'Сохраняем attempt_id вместе с заказом.',reason:'Банк может принять платёж до обрыва связи.'}],
  reasons:[],files:['src/payments/claim.ts'],tests:[],reported:[]}
 const graph={ready:true,version:'0.9.61',updated:Date.UTC(2026,11,21,15,45)/1000,files:384,nodes:2871,edges:6418,skipped:0,
  hits:[
   {label:'claimPayment',file:'src/payments/claim.ts',line:48,links:[
    {direction:'in',relation:'calls',label:'submitOrder',file:'src/orders/checkout.ts',line:82},
    {direction:'out',relation:'calls',label:'findAttempt',file:'src/payments/attempts.ts',line:19}
   ]},
   {label:'sendReceipt',file:'src/receipts/send.ts',line:26,links:[
    {direction:'in',relation:'calls',label:'queueReceipt',file:'src/jobs/receipts.ts',line:32}
   ]}
  ]}
 const snippet=[
  'export async function claimPayment(key: string) {',
  '  const prior = await db.findOne<PaymentRow>(key)',
  '  if (prior) return prior',
  '  return db.insert({ key })',
  '}'
 ].join('\n')
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  if(d?.cwd&&d.cwd!==project.cwd)throw Error('Incorrect project scope')
  switch(cmd){
   case 'load_state':return JSON.parse(sessionStorage.getItem('saved')||'null')||structuredClone(fixture)
   case 'save_state':{
    sessionStorage.setItem('saved',JSON.stringify(d.data))
    const p=d.data.projects[0]
    host.saves.push({counter:p.counter,tasks:p.tasks.map(t=>[t.id,t.messages.length])})
    return
   }
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36,windowDurationMins:10080},models:['gpt-6.2-sol','gpt-6.3-astra']}
   case 'list_skills':return ['debugging-and-error-recovery','test-driven-development']
   case 'graph_refresh':return {...graph,hits:[]}
   case 'memory_find':{
    host.queries.push(structuredClone(d))
    const rows=hits.filter(h=>h.task!==d.exclude)
    return structuredClone({hits:rows,total:9,count:rows.length,next:null,graph,semantic:{state:'ready',indexed:9,total:9}})
   }
   case 'estimate_tokens':host.estimates.push(d.text);return Math.ceil(d.text.length/3)
   case 'graph_snippet':host.snippets.push(structuredClone(d));return {file:d.file,start:48,end:52,text:snippet}
   case 'launch':{
    const review=d.req.access==='read',thread='thread-'+d.runId
    host.runs.push({id:d.id,...structuredClone(d.req)})
    d.events.onmessage({kind:'thread',thread})
    if(review&&host.failReview){host.failReview=false;throw Error('Проверка прервана')}
    return {thread,tokens:120,observations:[],text:review?'Проверил параллельные запросы.':'Добавил проверку повтора перед списанием.'}
   }
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})

const query='Исправь повторное списание при оплате заказа и добавь тест на два одновременных запроса.'
const modal=page.locator('dialog[open]')
const panel=modal.locator('#ctx-panel')
const raw=modal.locator('pre#ctx-raw')
const click=async cmd=>(await modal.isVisible()?modal:page).locator('[data-do="'+cmd+'"]:visible').first().click()
const snap=async file=>{
 if(!process.env.SHOTS)return
 await page.waitForFunction(()=>/\d/.test(document.querySelector('#ctx-size')?.textContent))
 await page.screenshot({animations:'disabled',path:resolve(process.env.SHOTS,file+'.png')})
}
const boxes=kind=>panel.locator('.ctx-item[data-kind="'+kind+'"] input[type=checkbox]')
async function toggle(kind,index,expected){
 const box=boxes(kind).nth(index)
 assert.equal(await box.isChecked(),!expected,kind+' #'+index)
 await box.click()
 assert.equal(await box.isChecked(),expected,kind+' #'+index)
}
async function preview(){
 await page.fill('#input',query)
 await click('context')
 await panel.waitFor()
 await boxes('memory').first().waitFor()
}
async function prompt(){
 if(!await raw.isVisible())await click('ctx-prompt')
 await raw.waitFor()
 await page.waitForFunction(()=>{
  const text=document.querySelector('#ctx-raw')?.textContent
  const value=id=>Number(document.getElementById(id)?.textContent.replace(/\D/g,''))
  return text&&window.host.estimates.includes(text)&&value('ctx-chars')===Array.from(text).length&&value('ctx-size')===Math.ceil(text.length/3)
 })
 return raw.textContent()
}
async function cancel(){
 await click('ctx-back')
 await modal.waitFor({state:'hidden'})
 assert.equal(await page.inputValue('#input'),query)
}
async function send(id){
 const expected=await prompt()
 const offset=await page.evaluate(()=>window.host.runs.length)
 await click('ctx-send')
 await page.waitForFunction(id=>JSON.parse(sessionStorage.getItem('saved')||'null')?.projects[0].tasks.some(t=>t.id===id&&t.state==='done'),id)
 const runs=await page.evaluate(offset=>window.host.runs.slice(offset),offset)
 assert.deepEqual(runs.map(r=>[r.id,r.access,r.memory]),[[id,'project',false],[id,'read',false]])
 assert.equal(runs[0].prompt,expected)
 assert.match(runs[1].prompt,/Добавил проверку повтора перед списанием/)
 return runs
}

try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 // An existing chat without a thread supplies its local archive.
 await preview()
 assert.ok(await boxes('archive').count()>0)
 const original=await prompt()
 assert.match(original,/resumeCheckout/)
 await click('ctx-prompt')
 await toggle('archive',0,false)
 assert.doesNotMatch(await prompt(),/CheckoutPage/)
 await cancel()

 await click('new')
 await preview()
 for(const [kind,count] of Object.entries({note:2,skill:2,memory:3,file:2,archive:0,snippet:0})){
  assert.equal(await boxes(kind).count(),count,kind)
 }
 await snap('context')
 const full=await prompt()
 assert.ok(full.includes(query))
 assert.match(full,/BS-042/)
 assert.match(full,/BS-039/)
 assert.match(full,/Банк может принять платёж до обрыва связи/)
 assert.match(full,/reserveTTL/)
 assert.match(full,/retryAfterTimeout/)
 assert.match(full,/ReceiptDigest/)
 assert.match(full,/debugging-and-error-recovery/)
 assert.match(full,/queueReceipt/)
 assert.doesNotMatch(full,/resumeCheckout|PaymentRow/)
 await click('ctx-trim')
 const trimmed=await prompt()
 assert.ok(trimmed.length<full.length)
 assert.match(trimmed,/operation_key/)
 assert.doesNotMatch(trimmed,/reserveTTL|ReceiptDigest|sendReceipt/)
 await click('ctx-only')
 const minimal=await prompt()
 assert.ok(minimal.includes(query)&&minimal.length<trimmed.length)
 assert.doesNotMatch(minimal,/herness_memory|Graphify|operation_key|attempt_id|test-driven-development/)
 await click('ctx-reset')
 assert.equal(await prompt(),full)
 await cancel()
 await preview()
 const before=await page.evaluate(()=>window.host)
 assert.equal(before.runs.length,0)
 assert.equal(before.snippets.length,0)
 for(const state of before.saves){
  assert.deepEqual(state,{counter:43,tasks:[['BS-043',2],['BS-042',3],['BS-039',2]]})
 }
 assert.ok(before.queries.every(q=>q.query===query&&q.cwd==='/workspace/DEMO SHOP'))

 // Fetching a snippet for inspection must not send its contents.
 await modal.locator('input[data-links]').first().uncheck()
 const unlinked=await prompt()
 assert.match(unlinked,/claimPayment/)
 assert.doesNotMatch(unlinked,/findAttempt|submitOrder|herness_memory/)
 await click('ctx-reset')
 await click('ctx-prompt')
 await click('ctx-snippet:0')
 await boxes('snippet').first().waitFor()
 assert.deepEqual(await page.evaluate(()=>window.host.snippets),[
  {cwd:'/workspace/DEMO SHOP',file:'src/payments/claim.ts',line:48,label:'claimPayment'}
 ])
 assert.equal(await boxes('snippet').first().isChecked(),false)
 assert.equal(await prompt(),full)
 await click('ctx-prompt')
 await toggle('snippet',0,true)
 await toggle('note',1,false)
 await toggle('skill',0,false)
 await toggle('memory',1,false)
 await toggle('memory',2,false)
 await toggle('file',1,false)
 await panel.locator('[data-kind=snippet]').first().evaluate(el=>el.scrollIntoView({block:'center'}))
 await snap('context-code')
 const excluded=/reserveTTL|Срок брони|debugging-and-error-recovery|retryAfterTimeout|BS-039|ReceiptDigest|sendReceipt|queueReceipt|src\/receipts\/send.ts|src\/jobs\/receipts.ts/
 const chosen=await prompt()
 assert.doesNotMatch(chosen,excluded)
 for(const term of ['operation_key','test-driven-development','BS-042','attempt_id','claimPayment','submitOrder','src/payments/claim.ts','db.findOne<PaymentRow>(key)',query]){
  assert.ok(chosen.includes(term),term)
 }
 assert.equal(await modal.locator('paymentrow').count(),0)
 await snap('context-prompt')
 await click('ctx-review')
 const review=await prompt()
 assert.match(review,/ревьюер/i)
 assert.doesNotMatch(review,excluded)
 await click('ctx-main')
 assert.equal(await prompt(),chosen)
 assert.equal(await page.evaluate(()=>window.host.runs.length),0)
 const [main,reviewer]=await send('BS-044')
 assert.equal(main.prompt,chosen)
 assert.doesNotMatch(reviewer.prompt,excluded)

 // Each exclusion must close the memory tool on its own, in both passes.
 for(const [id,kind,index,term] of [
  ['BS-045','note',1,/reserveTTL/],
  ['BS-046','memory',1,/retryAfterTimeout/],
  ['BS-047','file',1,/queueReceipt/]
 ]){
  await click('new')
  await preview()
  assert.match(await prompt(),term)
  await click('ctx-prompt')
  await toggle(kind,index,false)
  for(const run of await send(id))assert.doesNotMatch(run.prompt,term)
 }
 // A failed review must not restart the executor or resume the executor's session.
 await click('new')
 await page.evaluate(()=>window.host.failReview=true)
 const originalRequest=query+' 🛒'
 await page.fill('#input',originalRequest)
 await click('context')
 await panel.waitFor()
 await click('ctx-only')
 assert.ok((await prompt()).includes(originalRequest))
 await click('ctx-send')
 await page.locator('[data-do=retryReview]').waitFor()
 const attempts=await page.evaluate(()=>window.host.runs.length)
 await click('retryReview')
 await boxes('archive').first().waitFor()
 assert.equal(await modal.locator('[data-do=ctx-main]').count(),0)
 await toggle('memory',0,false)
 const retry=await prompt()
 assert.match(retry,/Добавил проверку повтора перед списанием/)
 assert.equal(retry.split(originalRequest).length,2)
 await click('ctx-send')
 await page.locator('.status.done').waitFor()
 const retries=await page.evaluate(n=>window.host.runs.slice(n),attempts)
 assert.equal(retries.length,1)
 assert.deepEqual([retries[0].access,retries[0].thread,retries[0].memory,retries[0].prompt],['read',null,false,retry])
 assert.deepEqual(await page.evaluate(()=>window.host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Context preview, token estimate, selective recall, snippet opt-in and review: passed')
}catch(e){
 console.error(errors,(await page.locator('body').innerText()).slice(-1100))
 throw e
}finally{await browser.close()}
