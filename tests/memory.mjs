import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850},locale:'ru-RU',timezoneId:'Europe/Stockholm'})
const errors=[]
page.setDefaultTimeout(4500)
page.on('pageerror',error=>errors.push(String(error)))
page.on('console',message=>{if(message.type()==='error')errors.push(message.text())})

await page.addInitScript(()=>{
 const question='Разберись, почему после повторного нажатия «Оплатить» в заказе появляются два списания.'
 const answer='При повторном запросе reserveOrder возвращает существующую бронь. Уникальность пары order_id и attempt_id обеспечивает индекс в базе.'
 const review='Проверил повторную доставку события. В журнале остаётся один платёж, статус заказа не меняется.'
 const action='Изменены файлы · src/payments/reserve.ts и tests/retry.spec.ts'
 const full=answer+'\n\n'+'На втором запросе сверяем запись с исходным заказом и сохраняем прежний идентификатор.\n'.repeat(240)+'\nКонтрольная точка архива 937. Пример разметки <img src="local-test">.'
 const ignored='В другом проекте используется StudioCacheKey.'
 const prior={
  id:'PRO-001',title:'Защита от двойной оплаты',state:'done',access:'project',log:[],
  messages:[
   {role:'user',text:question,time:'16:02'},
   {role:'assistant',text:full,time:'16:06',model:'gpt-6.3-astra'},
   {role:'assistant',text:review,time:'16:11',review:true,model:'gpt-6.2-sol'}
  ],
  observations:[{kind:'files',text:action,time:'16:04'}]
 }
 const other={
  id:'WEB-001',title:'Кэш карточки товара',state:'done',access:'project',log:[],
  messages:[{role:'user',text:ignored,time:'09:42'}]
 }
 const project=(id,code,name,t)=>({id,code,name,cwd:'/workspace/'+name,memo:[],counter:1,pinned:[],tasks:[t],sel:null})
 const primary=project('box','PRO','DEMO SHOP',prior),secondary=project('web','WEB','Студия',other)
 const fixture={pid:'box',mode:'auto',projects:[primary,secondary]}
 const graph={
  ready:true,version:'0.9.61',updated:Date.UTC(2026,11,21,15,12)/1000,
  files:384,nodes:2871,edges:6418,skipped:0,
  hits:[
   {label:'reserveOrder',file:'src/payments/reserve.ts',line:48,links:[
    {direction:'in',relation:'calls',label:'checkout',file:'src/orders/checkout.ts',line:22},
    {direction:'out',relation:'calls',label:'findExistingAttempt',file:'src/payments/attempts.ts',line:14},
    {direction:'out',relation:'imports',label:'PaymentRepository',file:'src/payments/repository.ts',line:8}
   ]},
   {label:'PaymentRepository',file:'src/payments/repository.ts',line:8,links:[]},
   {label:'checkout',file:'src/orders/checkout.ts',line:22,links:[]},
   {label:'findExistingAttempt',file:'src/payments/attempts.ts',line:14,links:[]},
   {label:'handlePaymentEvent',file:'src/payments/webhook.ts',line:36,links:[]}
  ]
 }
 const item=(t,kind,index,excerpt,time)=>({task:t.id,title:t.title,kind,index,excerpt,time})
 const history=[
  item(prior,'assistant',1,answer,'16:06'),item(prior,'review',2,review,'16:11'),
  item(prior,'user',0,question,'16:02'),item(prior,'observation',0,action,'16:04')
 ]
 const host=window.host={maps:[],finds:[],runs:[],unexpected:[]}
 const saved=()=>JSON.parse(sessionStorage.getItem('saved')||'null')||structuredClone(fixture)
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return saved()
   case 'save_state':sessionStorage.setItem('saved',JSON.stringify(d.data));return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:28,windowDurationMins:10080},models:['gpt-6.2-sol','gpt-6.3-astra','gpt-6-luna']}
   case 'list_skills':return []
   case 'history_list':
    if(d.cwd!==primary.cwd)throw Error('wrong project')
    return {cursor:null,items:d.archived?[{id:'archived',title:'Прежний порядок оплаты',updated:1800000000}]:[]}
   case 'history_read':
    if(d.cwd!==primary.cwd||d.id!=='archived')throw Error('wrong source')
    return {id:d.id,title:'Прежний порядок оплаты',skipped:1,messages:[{role:'user',text:'Какая схема?',time:'1800000000'},{role:'assistant',text:'Сверяли заказ до оплаты <img src=x>',time:'1800000010'}]}
   case 'graph_refresh':{
    host.maps.push(d.cwd)
    return d.cwd===primary.cwd?{...graph,hits:[]}:{...graph,files:16,nodes:87,edges:104,hits:[]}
   }
   case 'memory_find':{
    host.finds.push(structuredClone(d))
    if(d.cwd===secondary.cwd)return {
     hits:[item(other,'user',0,ignored,'09:42')],count:1,total:1,graph:{...graph,hits:[]}
    }
    if(d.cwd!==primary.cwd)throw Error('Unknown project '+d.cwd)
    const q=d.query.toLowerCase(),manual=d.exclude===null
    const hits=history.filter(h=>h.task!==d.exclude&&(!manual||h.excerpt.toLowerCase().includes(q)))
    const nodes=graph.hits.filter(n=>!manual||n.label.toLowerCase().includes(q))
    return {hits,count:hits.length,total:history.length,graph:{...graph,hits:nodes}}
   }
   case 'launch':{
    host.runs.push(structuredClone(d.req))
    d.events.onmessage({kind:'thread',thread:'session-'+d.id})
    d.events.onmessage({kind:'observation',activity:'files',text:'Изменены файлы · tests/orders.spec.ts'})
    return {thread:'session-'+d.id,tokens:120,text:'Проверка завершена.'}
   }
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})

const modal=page.locator('dialog[open]')
const click=async cmd=>(await modal.isVisible()?modal:page).locator('[data-do="'+cmd+'"]:visible').first().click()
const snap=async file=>{if(process.env.SHOTS)await page.screenshot({path:resolve(process.env.SHOTS,file+'.png')})}
const saved=()=>page.evaluate(()=>JSON.parse(sessionStorage.getItem('saved')))
const send=async text=>{
 await page.fill('#input',text)
 await page.press('#input','Enter')
 await page.waitForFunction(()=>window.host.runs.length===1)
 await page.locator('.status.done').waitFor()
}

try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await page.waitForFunction(()=>window.host.maps.length>0)
 assert.deepEqual(await page.evaluate(()=>window.host.maps),['/workspace/DEMO SHOP'])
 await click('memory')
 await modal.locator('.mem-hit').first().waitFor()
 assert.equal(await modal.locator('.mem-hit').count(),4)
 assert.doesNotMatch(await modal.innerText(),/StudioCacheKey/)
 await page.fill('#memory-query','повтор')
 await modal.locator('mark').first().waitFor()
 assert.equal(await modal.locator('.mem-hit').count(),3)
 await snap('memory')
 await click('mem-detail:0')
 const original=await modal.locator('.mem-original').innerText()
 assert.ok(original.length>18000)
 assert.match(original,/Контрольная точка архива 937/)
 assert.equal(await modal.locator('img').count(),0)
 await click('mem-adjacent:0')
 assert.match(await modal.locator('.mem-original').innerText(),/два списания/)
 await click('mem-back')
 assert.equal(await page.inputValue('#memory-query'),'повтор')
 await click('mem-tab:graph')
 await modal.locator('.graph-summary').waitFor()
 await snap('graph')
 await click('mem-node:0')
 assert.match(await modal.innerText(),/findExistingAttempt/)
 assert.match(await modal.innerText(),/src\/orders\/checkout\.ts:22/)
 await click('mem-history')
 await modal.locator('.mem-hit').first().waitFor()
 assert.equal(await page.inputValue('#memory-query'),'reserveOrder')
 assert.equal(await modal.locator('.mem-hit').count(),1)
 await click('close')

 await click('project:web')
 await click('memory')
 await modal.locator('.mem-hit').first().waitFor()
 assert.match(await modal.innerText(),/StudioCacheKey/)
 assert.doesNotMatch(await modal.innerText(),/reserveOrder/)
 await click('close')
 await click('project:box')
 assert.deepEqual(await page.evaluate(()=>window.host.maps),['/workspace/DEMO SHOP','/workspace/Студия'])
 const manual=await page.evaluate(()=>window.host.finds)
 assert.ok(manual.every(call=>call.exclude===null))
 assert.ok(manual.some(call=>call.cwd==='/workspace/Студия'))
 assert.ok(manual.some(call=>call.cwd==='/workspace/DEMO SHOP'&&call.query==='повтор'))
 const text='Где проверяется защита от дублей?'
 await send(text)
 const first=await page.evaluate(()=>window.host)
 const auto=first.finds.filter(call=>call.exclude!==null)
 assert.equal(auto.length,1)
 assert.equal(auto[0].cwd,'/workspace/DEMO SHOP')
 assert.equal(auto[0].exclude,'PRO-002')
 assert.equal(auto[0].query,text)
 assert.equal(first.runs[0].memory,true)
 assert.match(first.runs[0].prompt,/PRO-001/)
 assert.match(first.runs[0].prompt,/order_id и attempt_id/)
 assert.match(first.runs[0].prompt,/src\/payments\/reserve\.ts:48/)
 assert.match(first.runs[0].prompt,/findExistingAttempt/)
 assert.doesNotMatch(first.runs[0].prompt,/StudioCacheKey|Контрольная точка архива 937/)
 assert.deepEqual(first.unexpected,[])
 const selected=(await saved()).projects[0].tasks.find(t=>t.id==='PRO-002')
 assert.ok(selected.observations.some(o=>o.text.includes('tests/orders.spec.ts')))
 await click('memory')
 await click('mem-config')
 await click('mem-toggle')
 await page.waitForFunction(()=>JSON.parse(sessionStorage.saved).projects[0].recall===false)
 await click('close')
 await page.reload()
 await page.locator('#input').waitFor()
 await send(text)
 const next=await page.evaluate(()=>window.host)
 assert.equal(next.runs[0].memory,false)
 assert.doesNotMatch(next.runs[0].prompt,/order_id|reserveOrder|findExistingAttempt|StudioCacheKey|herness_memory/)
 assert.ok(next.finds.every(call=>call.exclude===null))
 await click('memory')
 await modal.locator('.mem-hit').first().waitFor()
 assert.match(await modal.innerText(),/reserveOrder/)
 assert.deepEqual(next.unexpected,[])
 await click('mem-import')
 await click('mem-archive:yes')
 await click('mem-pick:0')
 await modal.locator('#import-preview .mem-original').waitFor()
 assert.equal((await saved()).projects[0].tasks.length,2)
 assert.equal(await modal.locator('img').count(),0)
 await click('mem-save')
 await page.locator('.status.paused').waitFor()
 const copied=(await saved()).projects[0].tasks[0]
 assert.equal(copied.importId,'archived')
 assert.equal(copied.access,'read')
 assert.equal(copied.thread,undefined)
 assert.equal(copied.messages.length,2)
 assert.equal(await page.evaluate(()=>window.host.runs.length),1)
 await click('memory');await click('mem-import');await click('mem-archive:yes')
 await modal.locator('.mem-empty').waitFor()
 assert.equal(await modal.locator('[data-do="mem-pick:0"]').count(),0)
 assert.deepEqual(errors,[])
 console.log('Project memory, full originals, graph, automatic context and opt-out with simulated host: passed')
}catch(e){
 console.error(errors,(await page.locator('body').innerText()).slice(-900))
 throw e
}finally{await browser.close()}
