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
 const host=window.host={searches:[],timelines:[],retries:0,failed:false,building:false,runs:[],unexpected:[]}
 const task=(id,title,time,question,answer,observations)=>({
  id,title,state:'done',access:'project',messages:[
   {role:'user',text:question,time},
   {role:'assistant',model:'gpt-6.2-sol',time,text:answer}
  ],
  log:[],observations:observations.map(([kind,text])=>({kind,text,time,at:1})),
  thread:'session-'+id
 })
 const previous=task('BS-014','Бронь на время оплаты','16.12.26, 10:28',
  'Как защитить заказ, когда покупатель возвращается на страницу оплаты?',
  'Сохраняем бронь через reserveOrder. Срок жизни попытки задаёт attemptTTL. Через 15 минут можно создать новую попытку.',
  [['files','Изменены файлы · src/payments/reserve.ts']])
 const bank=task('BS-019','Повторные уведомления банка','19.12.26, 12:15',
  'Почему банк сообщает об одном платеже несколько раз?',
  'С карты дважды сняли деньги при повторной доставке события. Добавили проверку идентификатора операции до смены статуса заказа.',
  [['test','Пройдены 8 тестов обработки уведомлений']])
 const current=task('BS-022','Защита от двойного списания','21.12.26, 16:42',
  'Запрети повторное списание при одновременных запросах.',
  'Вместо reserveOrder теперь используем claimPayment. Уникальный индекс по номеру заказа и попытке оплаты защищает от дублей.',
  [['files','Изменены файлы · src/payments/claim.ts'],['test','Пройдены 12 тестов оплаты']])
 const project={id:'box',name:'DEMO SHOP',cwd:'/workspace/DEMO SHOP',code:'BS',counter:22,
  sel:previous.id,tasks:[current,bank,previous],pinned:[],
  memo:[{title:'Правило резервирования',text:'Для проверки оплаты всегда читать LegacyPaymentMemo.',pinned:true}]}
 const initial={projects:[project],pid:project.id,mode:'auto'}
 const saved=()=>JSON.parse(sessionStorage.getItem('saved')||'null')||structuredClone(initial)
 const graph={ready:true,version:'0.9.61',updated:Date.UTC(2026,11,21,15,45)/1000,files:384,nodes:2871,edges:6418,skipped:0,hits:[]}
 const status=()=>({state:host.failed?'error':host.building?'building':'ready',total:11,indexed:host.failed||host.building?0:11})
 const history=()=>{
  const p=saved().projects[0]
  const items=p.tasks.flatMap(t=>t.messages.flatMap((m,index)=>m.role!=='assistant'?[]:[{
   task:t.id,title:t.title,kind:m.review?'review':'assistant',index,time:m.time,excerpt:m.text,
   question:t.messages[index-1].text,observations:t.observations.filter(o=>o.at===index),
   outdated:t.outdated?.['assistant:'+index]||null
  }]))
  const notes=p.memo.map((n,index)=>({task:'',index,title:n.title,kind:'note',excerpt:n.text,time:'',outdated:n.outdated||null}))
  const outdated=[...items,...notes].filter(h=>h.outdated).sort((a,b)=>b.outdated.at-a.outdated.at)
  return {items,outdated,total:items.length,next:null}
 }
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  if(d?.cwd&&d.cwd!==project.cwd)throw Error('Incorrect project scope')
  switch(cmd){
   case 'load_state':return saved()
   case 'save_state':sessionStorage.setItem('saved',JSON.stringify(d.data));return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36,windowDurationMins:10080},models:['gpt-6.2-sol','gpt-6.3-astra']}
   case 'list_skills':return []
   case 'graph_refresh':return graph
   case 'semantic_status':return status()
   case 'semantic_retry':host.failed=false;host.retries++;return
   case 'project_timeline':host.timelines.push(d);return history()
   case 'memory_find':{
    host.searches.push(d)
    const q=d.query.toLowerCase(),mode=d.mode||'hybrid'
    const rows=history().items.filter(h=>!h.outdated&&h.task!==d.exclude)
    const semantic=!host.failed&&!host.building&&mode!=='words'&&q.includes('с карты дважды')
    const hits=rows.filter(h=>d.exclude||!q||semantic||h.excerpt.toLowerCase().includes(q)).map((h,i)=>({
     ...h,offset:0,size:h.excerpt.length,...(semantic?{similarity:[0.76,0.68,0.49][i]}:{})
    }))
    return {hits,total:11,count:hits.length,next:null,graph,semantic:status()}
   }
   case 'launch':
    host.runs.push(structuredClone(d.req))
    d.events.onmessage({kind:'thread',thread:'fresh-session'})
    if(host.pause){host.pause=false;await new Promise(resolve=>host.resume=resolve)}
    return {thread:'fresh-session',tokens:100,text:'Проверка завершена.'}
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})

const modal=page.locator('dialog[open]')
const control=cmd=>modal.locator('[data-do="'+cmd+'"]:visible').first()
const click=async cmd=>(await modal.isVisible()?modal:page).locator('[data-do="'+cmd+'"]:visible').first().click()
const dismiss=async()=>{if(await modal.isVisible())await click('close')}
const snap=async file=>{if(process.env.SHOTS)await page.screenshot({animations:'disabled',path:resolve(process.env.SHOTS,file+'.png')})}
const query='С карты дважды сняли деньги'
async function waitForSearch(mode,text=query){
 await page.waitForFunction(([mode,text])=>{
  const last=window.host.searches.at(-1)
  return last?.query===text&&(last.mode||'hybrid')===mode
 },[mode,text])
}
async function setMode(mode){
 await click('mem-mode:'+mode)
 await waitForSearch(mode)
}
async function outdated(kind,expected){
 await page.waitForFunction(([kind,expected])=>{
  const p=JSON.parse(sessionStorage.getItem('saved')||'null')?.projects[0]
  if(!p)return false
  const flag=kind==='note'?p.memo[0].outdated:p.tasks.find(t=>t.id==='BS-014').outdated?.['assistant:1']
  return expected?flag?.by==='BS-022':!flag
 },[kind,expected])
}
async function markOld(kind){
 await click('mem-stale')
 await modal.locator('select#mem-replacement').selectOption('BS-022')
 await click('mem-confirm-stale')
 await outdated(kind,true)
 await dismiss()
}

try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await page.evaluate(()=>window.host.building=true)
 await click('memory')
 await page.fill('#memory-query',query)
 await waitForSearch('hybrid')
 assert.match(await modal.innerText(),/Индексация/)
 assert.equal(await modal.locator('.mem-hit').count(),1)
 await page.evaluate(()=>window.host.building=false)
 await control('mem-detail:2').waitFor()
 assert.match(await modal.innerText(),/MiniLM · локально/)
 await setMode('words')
 assert.equal(await modal.locator('[data-do^="mem-detail:"]').count(),1)
 assert.match(await modal.innerText(),/уведомления банка/)
 await setMode('meaning')
 await control('mem-detail:2').waitFor()
 assert.match(await modal.innerText(),/claimPayment/)
 await snap('semantic')
 await page.setViewportSize({width:760,height:590})
 assert.ok(await modal.evaluate(d=>d.scrollWidth<=d.clientWidth+1&&d.scrollHeight<=d.clientHeight+1))
 await snap('semantic-compact')
 await page.setViewportSize({width:1340,height:850})
 await setMode('hybrid')
 await click('mem-detail:0')
 assert.match(await modal.locator('.mem-original').innerText(),/Вместо reserveOrder теперь/)
 await click('mem-back')
 await click('mem-tab:timeline')
 await control('mem-detail:0').waitFor()
 assert.match(await modal.innerText(),/Защита от двойного списания/)
 assert.match(await modal.innerText(),/Сверить с BS-022/)
 const timelines=await page.evaluate(()=>window.host.timelines)
 assert.equal(timelines[0].cwd,'/workspace/DEMO SHOP')
 assert.equal(timelines[0].offset,0)
 await snap('timeline')
 await modal.locator('summary').first().click()
 assert.match(await modal.innerText(),/Пройдены 12 тестов оплаты/)
 await click('mem-detail:2')
 await click('mem-stale')
 assert.equal(await modal.locator('#mem-replacement').inputValue(),'BS-022')
 await click('mem-cancel-stale')
 await click('mem-back')
 await click('mem-detail:0')
 assert.match(await modal.locator('.mem-original').innerText(),/claimPayment/)
 await dismiss()

 // A failed vector index must keep keyword lookup available and offer a retry.
 await page.evaluate(()=>window.host.failed=true)
 await click('memory')
 await page.fill('#memory-query',query)
 await control('mem-retry').waitFor()
 await modal.getByText('Повторные уведомления банка',{exact:true}).first().waitFor()
 await click('mem-retry')
 await page.waitForFunction(()=>window.host.retries===1&&!window.host.failed)
 await control('mem-retry').waitFor({state:'hidden'})
 await dismiss()

 await click('memory')
 await page.fill('#memory-query','attemptTTL')
 await modal.locator('mark').filter({hasText:'attemptTTL'}).first().waitFor()
 await click('mem-detail:0')
 assert.match(await modal.locator('.mem-original').innerText(),/attemptTTL/)
 await markOld('answer')
 await click('memory');await click('mem-tab:notes');await click('editNote:0')
 await markOld('note')

 // Build a completely new thread for the same task. Neither the stale message
 // nor the pinned but stale note may re-enter through the six-message archive.
 await page.reload()
 await click('more');await click('fresh')
 await page.fill('#input','Проверь действующую схему оплаты заказа')
 await page.press('#input','Enter')
 await page.waitForFunction(()=>window.host.runs.length===1)
 await page.locator('.status.done').waitFor()
 const run=await page.evaluate(()=>window.host.runs[0])
 assert.equal(run.thread,null)
 assert.match(run.prompt,/claimPayment/)
 assert.doesNotMatch(run.prompt,/attemptTTL|LegacyPaymentMemo/)

 await click('memory');await click('mem-tab:timeline');await click('mem-filter:outdated')
 const past=modal.locator('[data-do^="mem-detail:"]').filter({hasText:'attemptTTL'})
 await past.first().click()
 assert.match(await modal.locator('.mem-original').innerText(),/attemptTTL/)
 await click('mem-restore')
 await outdated('answer',false)
 await dismiss()
 await click('memory');await click('mem-tab:notes');await click('editNote:0')
 await click('mem-restore')
 await outdated('note',false)
 await dismiss()
 await click('memory')
 await page.fill('#memory-query','attemptTTL')
 await modal.locator('mark').filter({hasText:'attemptTTL'}).first().waitFor()
 await dismiss()

 // Exclusions applied while the first agent is busy must reach its independent reviewer.
 await click('task:BS-019')
 await click('mode');await click('modeSet:deep')
 await page.evaluate(()=>window.host.pause=true)
 await page.fill('#input','Проверь схему бронирования заказа')
 await page.press('#input','Enter')
 await page.waitForFunction(()=>window.host.resume!=null)
 const original=await page.evaluate(()=>window.host.runs.at(-1))
 assert.match(original.prompt,/LegacyPaymentMemo/)
 assert.match(original.prompt,/attemptTTL/)
 await click('memory')
 await page.fill('#memory-query','attemptTTL')
 await modal.locator('mark').filter({hasText:'attemptTTL'}).first().waitFor()
 await click('mem-detail:0')
 await markOld('answer')
 await click('memory');await click('mem-tab:notes');await click('editNote:0')
 await markOld('note')
 await page.evaluate(()=>window.host.resume())
 await page.waitForFunction(()=>window.host.runs.length===3)
 await page.locator('.status.done').waitFor()
 const review=await page.evaluate(()=>window.host.runs.at(-1))
 assert.equal(review.access,'read')
 assert.doesNotMatch(review.prompt,/attemptTTL|LegacyPaymentMemo/)
 assert.deepEqual(await page.evaluate(()=>window.host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Semantic modes, timeline, retry, stale context exclusion and restoration: passed')
}catch(e){
 console.error(errors,(await page.locator('body').innerText()).slice(-1100))
 throw e
}finally{await browser.close()}
