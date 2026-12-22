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
 const host=window.host={outcomes:[],searches:[],runs:[],unexpected:[]}
 const card=(task,title,time,question,summary,details)=>({
  task,title,time,question,summary,kind:'assistant',index:1,model:'gpt-6.3-astra',
  decisions:[],reasons:[],reported:[],files:[],tests:[],...details
 })
 const reason='Банк повторяет запрос при потере ответа.'
 const payment=card('BS-032','Защита от двойного списания','21.12.26, 16:42',
  'Как избежать второго списания при повторе запроса?',
  'Повторный запрос возвращает уже созданный платёж.',{
   decisions:[{text:'Храним ключ попытки оплаты в базе заказов.',reason}],
   reasons:[reason],files:['src/payments/claim.rs','tests/payments.rs'],
   tests:[{runner:'cargo test',exit:1,direct:true}],
   reported:['Вручную проверил оплату в двух вкладках.']
  })
 const review=card('BS-031','Срок действия брони','21.12.26, 15:18',
  'Проверь освобождение товара при отмене заказа.',
  'После отмены заказа остаток снова доступен для покупки.',{
   kind:'review',index:2,model:'gpt-6.2-sol',tests:[{runner:'cargo test',exit:0,direct:true}]
  })
 const delivery=card('BS-030','Выбор пункта выдачи','20.12.26, 11:05',
  'Сохрани выбранный пункт при возврате в корзину.',
  'Адрес выдачи сохраняется вместе с корзиной.',{
   decisions:[{text:'Привязали пункт выдачи к корзине.',reason:'Доставка зависит от состава заказа.'}],
   files:['src/checkout/delivery.rs']
  })
 const probe='<em data-outcome-probe>StudioCacheKey</em>'
 const other=card('ST-001','Кэш оплаты '+probe,'19.12.26, 10:20','Как устроен кэш '+probe+'?',probe,{
  decisions:[{text:probe,reason:probe}],reasons:[probe],reported:[probe],files:['src/'+probe+'.ts'],
  tests:[{runner:probe,exit:0,direct:true}]
 })
 const task=c=>{
  const messages=[{role:'user',text:c.question,time:c.time}]
  if(c.kind==='review')messages.push({role:'assistant',model:'gpt-6.3-astra',text:'Добавил возврат остатка.',time:c.time})
  messages.push({role:'assistant',model:c.model,time:c.time,review:c.kind==='review',
   text:c.summary+' '+c.reasons.join(' ')+'\n\nПолная запись из '+c.task+'.'})
  return {id:c.task,title:c.title,access:'project',messages,state:'done',log:[]}
 }
 const project=(id,code,name,counter,cards)=>({
  id,code,name,counter,cwd:'/workspace/'+name,memo:[],pinned:[],tasks:cards.map(task),sel:cards[0].task
 })
 const main=[payment,review,delivery]
 const box=project('box','BS','DEMO SHOP',32,main),studio=project('studio','ST','Студия',1,[other])
 const fixture={pid:'box',mode:'deep',projects:[box,studio]}
 const saved=()=>JSON.parse(sessionStorage.getItem('saved')||'null')||structuredClone(fixture)
 const graph={ready:true,version:'0.9.61',updated:Date.UTC(2026,11,21,15,45)/1000,files:384,nodes:2871,edges:6418,skipped:0,hits:[]}
 const scoped=({cwd,exclude})=>{
  const p=saved().projects.find(p=>p.cwd===cwd)
  if(!p)throw Error('Unknown project '+cwd)
  return (p.id===box.id?main:[other]).filter(c=>{
   const t=p.tasks.find(t=>t.id===c.task)
   return t&&t.id!==exclude&&!t.outdated?.[c.kind+':'+c.index]
  })
 }
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return saved()
   case 'save_state':sessionStorage.setItem('saved',JSON.stringify(d.data));return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36,windowDurationMins:10080},models:['gpt-6.2-sol','gpt-6.3-astra']}
   case 'list_skills':return []
   case 'graph_refresh':return graph
   case 'project_outcomes':{
    host.outcomes.push(structuredClone(d))
    const rows=scoped(d).filter(c=>JSON.stringify(c).toLowerCase().includes(d.query.toLowerCase()))
     .filter(c=>d.filter==='all'||(d.filter==='failed'?c.tests.some(t=>t.exit===1):c[d.filter].length))
    return {items:rows.slice(d.offset),count:rows.length,next:null}
   }
   case 'memory_find':{
    host.searches.push(structuredClone(d))
    const rows=scoped(d)
    const hits=rows.filter(c=>d.exclude?c.task===payment.task||c.task===other.task:true)
     .map(c=>({task:c.task,title:c.title,time:c.time,kind:c.kind,index:c.index,excerpt:c.summary,outcome:c}))
    return {hits,total:rows.length,count:hits.length,next:null,graph,semantic:{state:'ready',indexed:8,total:8}}
   }
   case 'launch':{
    const review=d.req.access==='read',thread='thread-'+d.runId
    host.runs.push({id:d.id,runId:d.runId,...structuredClone(d.req)})
    d.events.onmessage({kind:'thread',thread})
    const path='src/payments/retry.rs',exit=review?0:1
    const files={kind:'observation',activity:'files',files:[path],text:'Изменены файлы · '+path}
    const tests={kind:'observation',activity:'tests',test:{runner:'cargo test',exit,direct:true},text:'Команда с cargo test · код выхода '+exit}
    // One event is already visible on the channel. The result includes the full sequence.
    const observations=review?[tests]:[files,tests]
    d.events.onmessage(structuredClone(observations[0]))
    return {thread,observations,tokens:100,text:review?'Проверил обработку повтора.':'Сохранил ключ попытки.'}
   }
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})

const modal=page.locator('dialog[open]')
const control=cmd=>modal.locator('[data-do="'+cmd+'"]:visible').first()
const click=async cmd=>(await modal.isVisible()?modal:page).locator('[data-do="'+cmd+'"]:visible').first().click()
const snap=async file=>{if(process.env.SHOTS)await page.screenshot({animations:'disabled',path:resolve(process.env.SHOTS,file+'.png')})}
const cards=modal.locator('[data-do^="mem-outcome:"]')
const saved=()=>page.evaluate(()=>JSON.parse(sessionStorage.getItem('saved')))
async function checkList(filter,ids,query='',cwd='/workspace/DEMO SHOP'){
 await page.waitForFunction(([cwd,query,filter,count])=>{
  const last=window.host.outcomes.at(-1)
  return last?.cwd===cwd&&last.query===query&&last.filter===filter&&last.offset===0&&
   document.querySelectorAll('dialog[open] [data-do^="mem-outcome:"]').length===count
 },[cwd,query,filter,ids.length])
 assert.equal(await control('mem-outcomes-filter:'+filter).getAttribute('aria-pressed'),'true')
 for(const [i,id] of ids.entries())assert.ok((await cards.nth(i).innerText()).includes(id))
}
async function openList(){
 await click('memory')
 await click('mem-tab:outcomes')
}
const query='Как устроена защита от двойного списания?'
async function launch(id){
 await click('new')
 await page.fill('#input',query)
 await page.press('#input','Enter')
 await page.waitForFunction(id=>JSON.parse(sessionStorage.getItem('saved')||'null')?.projects[0].tasks.some(t=>t.id===id&&t.state==='done'),id)
 return (await saved()).projects[0].tasks.find(t=>t.id===id)
}

try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 const all=['BS-032','BS-031','BS-030']
 await openList()
 await checkList('all',all)
 assert.doesNotMatch(await modal.innerText(),/StudioCacheKey/)
 await snap('outcomes')
 await page.setViewportSize({width:760,height:590})
 assert.ok(await modal.evaluate(d=>d.scrollWidth<=d.clientWidth+1&&d.scrollHeight<=d.clientHeight+1))
 await click('mem-outcome:0')
 assert.ok(await modal.evaluate(d=>d.scrollWidth<=d.clientWidth+1&&d.scrollHeight<=d.clientHeight+1))
 await snap('outcome-compact')
 await click('mem-file:0')
 assert.equal(await page.inputValue('#memory-query'),'src/payments/claim.rs')
 await page.setViewportSize({width:1340,height:850})
 await click('mem-tab:outcomes')
 await checkList('all',all)
 for(const [filter,ids] of [['decisions',['BS-032','BS-030']],['files',['BS-032','BS-030']],['tests',['BS-032','BS-031']],['failed',['BS-032']],['all',all]]){
  await click('mem-outcomes-filter:'+filter)
  await checkList(filter,ids)
 }
 await page.fill('#memory-query','списания')
 await checkList('all',['BS-032'],'списания')
 await click('mem-outcome:0')
 const detail=await modal.innerText()
 assert.match(detail,/BS-032/)
 assert.match(detail,/Храним ключ попытки оплаты/)
 assert.match(detail,/Банк повторяет запрос при потере ответа/)
 assert.match(detail,/src\/payments\/claim.rs/)
 assert.match(detail,/cargo test/)
 assert.match(detail,/код 1/i)
 assert.match(detail,/Вручную проверил оплату в двух вкладках/)
 assert.ok(!detail.split('\n').some(line=>line.includes('cargo test')&&line.includes('Вручную')))
 await snap('outcome-detail')
 await click('mem-original')
 assert.match(await modal.locator('.mem-original').innerText(),/Полная запись из BS-032/)
 await control('mem-stale').waitFor()
 await click('mem-return-card')
 await click('mem-back')
 await checkList('all',['BS-032'],'списания')
 await click('close')
 await click('more');await click('task-outcomes')
 await checkList('all',['BS-032'],'BS-032')
 await click('close')

 // A review is a distinct source, even with an assistant answer in the same task.
 await openList()
 await click('mem-outcome:1')
 await click('mem-original')
 assert.match(await modal.innerText(),/Ревью/i)
 assert.match(await modal.locator('.mem-original').innerText(),/Полная запись из BS-031/)
 await click('close')
 await click('project:studio')
 await openList()
 await checkList('all',['ST-001'],'','/workspace/Студия')
 assert.doesNotMatch(await modal.innerText(),/BS-032/)
 assert.equal(await modal.locator('[data-outcome-probe]').count(),0)
 await click('mem-outcome:0')
 assert.match(await modal.innerText(),/<em data-outcome-probe>StudioCacheKey<\/em>/)
 assert.equal(await modal.locator('[data-outcome-probe]').count(),0)
 await click('close')
 await click('project:box')

 // The reason occurs only in the card, never in the excerpt or the new conversation.
 const t=await launch('BS-033')
 const {runs,searches}=await page.evaluate(()=>window.host)
 const auto=searches.filter(d=>d.exclude)
 assert.deepEqual(auto.map(d=>[d.cwd,d.query,d.exclude]),[['/workspace/DEMO SHOP',query,t.id]])
 assert.equal(runs.length,2)
 assert.notEqual(runs[0].runId,runs[1].runId)
 assert.deepEqual(runs.map(r=>r.access),['project','read'])
 for(const [i,run] of runs.entries()){
  assert.ok(run.runId)
  assert.equal(run.id,t.id)
  assert.match(run.prompt,/BS-032/)
  assert.match(run.prompt,/Банк повторяет запрос при потере ответа/)
  assert.doesNotMatch(run.prompt,/StudioCacheKey|ST-001|Полная запись из/)
  const m=t.messages[i+1]
  assert.equal(m.role,'assistant')
  assert.equal(!!m.review,i===1)
  assert.equal(m.runId,run.runId)
 }
 assert.deepEqual(t.observations.map(o=>[o.kind,o.at,o.runId]),[
  ['files',1,runs[0].runId],['tests',1,runs[0].runId],['tests',2,runs[1].runId]
 ])
 assert.deepEqual(t.observations[0].files,['src/payments/retry.rs'])
 assert.deepEqual(t.observations[1].test,{runner:'cargo test',exit:1,direct:true})
 assert.deepEqual(t.observations[2].test,{runner:'cargo test',exit:0,direct:true})

 await openList()
 await click('mem-outcome:0')
 await click('mem-original')
 await click('mem-stale')
 await modal.locator('#mem-replacement').selectOption(t.id)
 await click('mem-confirm-stale')
 await page.waitForFunction(()=>JSON.parse(sessionStorage.saved).projects[0].tasks.find(t=>t.id==='BS-032').outdated?.['assistant:1']?.by==='BS-033')
 await checkList('all',['BS-031','BS-030'])
 await click('close')
 await click('mode');await click('modeSet:eco')
 await launch('BS-034')
 const final=await page.evaluate(()=>window.host)
 assert.equal(final.runs.length,3)
 assert.doesNotMatch(final.runs[2].prompt,/BS-032|Банк повторяет|StudioCacheKey/)
 assert.deepEqual(final.unexpected,[])
 assert.deepEqual(errors,[])
 console.log('Outcomes, sources, recall, run evidence, review and stale exclusion: passed')
}catch(e){
 console.error(errors,(await page.locator('body').innerText()).slice(-1100))
 throw e
}finally{await browser.close()}
