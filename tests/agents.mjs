import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850},locale:'ru-RU',timezoneId:'Europe/Stockholm'})
const errors=[]
page.setDefaultTimeout(4500)
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',e=>{if(e.type()==='error')errors.push(e.text())})
await page.addInitScript(()=>{
 const host=window.host={calls:[],unexpected:[],stops:[]}
 const models=['gpt-6.2-sol','gpt-6.3-astra','gpt-6-luna','gpt-6.1-terra']
 const task=(id,title)=>({id,title,state:'done',access:'project',messages:[],observations:[],log:[]})
 const order=task('SHOP-043','Защита от повторной оплаты')
 const catalog=task('SHOP-042','Поиск по каталогу')
 const cart=task('SHOP-041','Скидка при оформлении заказа')
 const stock=task('SHOP-040','Остатки на складе')
 const other=task('WEB-001','Форма обратной связи')
 const p={id:'shop',code:'SHOP',cwd:'/mock/shop',name:'Интернет-магазин',counter:43,tasks:[order,catalog,cart,stock],sel:order.id,memo:[],pinned:[]}
 const web={...p,id:'web',name:'Сайт студии',cwd:'/mock/web',code:'WEB',counter:1,tasks:[other],sel:other.id}
 const ref=new Date().setHours(16,42,10,0)
 const event=(text,operation,files=[],detail='',state='done')=>({
  type:operation==='write'?'files':'command',text,operation,files,detail,state
 })
 const pay='src/payments/checkout.ts',db='src/payments/repository.ts',test='tests/payments/checkout.spec.ts'
 const read=(...files)=>event('Чтение файла','read',files)
 const edits=(...files)=>event('Изменение файлов','write',files)
 const check=fail=>({...event('npm test',null,[],fail?'Код выхода 1 · 2,1 с':'Код выхода 0 · 3,8 с',fail?'error':'done'),inspection:{command:'npm test -- tests/payments/checkout.spec.ts'}})
 const actions=[
  read(pay),event('Поиск по файлам','search',[db,'src/payments/attempts.ts']),read(db),
  read('src/orders/confirm.ts',test),edits(pay,db),edits(test),check(true),
  read('tests/fixtures/orders.ts'),edits(test),check(false),{...event('Поиск в интернете',null),type:'search',inspection:{queries:['Ошибки при повторе платежа'],urls:['https://docs.example.org/payments']}}
 ]
 const runs=[]
 function add(t,runId,minutes,model,role,items,state='done'){
  const started=ref-minutes*60000
  const run={task:t.id,runId,model:models[model],role,state,access:role==='work'?'project':'read',
   started,ended:state==='active'?null:started+121000,items:items.map((e,i)=>({...e,at:started+(i*10+4)*1000}))}
  runs.unshift(run)
  if(state==='done')t.messages.push({role:'assistant',runId,model:run.model,at:run.ended,review:role==='review',
   ...(runId==='payment'?{timings:{prepareMs:27,firstMs:804,textMs:4012,sessionMs:39,totalMs:121027,reused:true}}:{}),
   text:runId==='payment'?'Повторная оплата возвращает действующий заказ. Проверил два одновременных запроса и повтор после таймаута.':'Проверил обработчик и его связи.',time:'16:44'})
  return run
 }
 stock.messages.push({role:'assistant',model:models[0],runId:'old',at:ref-90000000,text:'Проверил остатки.'})
 stock.observations.push({runId:'old',kind:'files',files:['src/inventory/stock.ts']},
  {runId:'old',kind:'tests',text:'npm test · код выхода 0',test:{exit:0}},
  {runId:'unrelated',kind:'files',files:['private.txt']})
 add(other,'web',100,2,'work',[read('src/contact.ts')])
 add(stock,'stock',175,3,'analysis',[read('src/inventory/list.ts')])
 add(cart,'coupon',130,0,'work',[edits('src/cart/coupon.ts'),check(false)])
 add(cart,'audit',118,1,'review',[read('src/cart/coupon.ts')])
 add(catalog,'failed',78,2,'work',[check(true)],'error')
 add(catalog,'fix',53,0,'work',[edits('src/catalog/search.ts'),check(false)])
 add(catalog,'verify',40,3,'verify',[check(false)])
 order.messages.push({role:'user',text:'Проверь повторную оплату заказа.'})
 add(order,'analysis',23,1,'analysis',[read('src/payments/validate.ts')])
 order.messages.push({role:'user',text:'Исправь обработчик и добавь тесты.'})
 add(order,'payment',0,0,'work',actions)
 const summary=({items,...r})=>({...r,count:items.length,files:new Set(items.flatMap(e=>e.files)).size,errors:items.filter(e=>e.state==='error').length})
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return structuredClone({mode:'eco',pid:p.id,projects:[p,web]})
   case 'save_state':host.saved=JSON.stringify(d.data);return
   case 'inspect':return {auth:'chatgpt',models,limits:{usedPercent:28,windowDurationMins:10080}}
   case 'list_skills':return []
   case 'graph_refresh':return {ready:true,nodes:2380}
   case 'memory_find':return {hits:[],graph:{hits:[]}}
   case 'agent_history':{
    host.calls.push(d)
    const project=[p,web].find(r=>r.cwd===d.cwd)
    const rows=runs.filter(r=>project.tasks.some(t=>t.id===r.task)&&(!d.task||d.task===r.task))
    if(!d.run)return {items:rows.slice(d.offset).map(summary),total:rows.length}
    const run=rows.find(r=>r.runId===d.run&&r.task===d.task)
    if(!run){host.unexpected.push(d);throw Error('Incorrect scope')}
    const items=structuredClone(run.items.slice(d.offset,d.offset+200))
    if(host.unsafe)items[0]={...items[0],text:'<img src=x>',detail:'<b>test</b>',files:['src/<img src=x>.ts']}
    return {run:summary(run),items,total:run.items.length}
   }
   case 'launch':return new Promise((resolve,reject)=>{
    const run=add(order,d.runId,-5,0,'work',[],'active')
    run.model=d.req.model;run.started=Date.now()
    host.live={...d,run,reject}
    host.emit=()=>{
     const e={...read('src/live.ts'),kind:'activity',id:'live',at:Date.now()}
     run.items.push(e);d.events.onmessage(e)
    }
   })
   case 'stop':
    host.stops.push(d)
    host.live.run.state='paused';host.live.run.ended=Date.now()
    host.live.reject(Error('Прервано'));return
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})

const modal=page.locator('dialog[open]')
const el=selector=>modal.locator(selector)
const click=async cmd=>(await modal.isVisible()?modal:page).locator('[data-do="'+cmd+'"]:visible').first().click()
const snap=async name=>{if(process.env.SHOTS)await page.screenshot({path:resolve(process.env.SHOTS,name+'.png'),animations:'disabled'})}
const runs=el('.agent-entry'),entries=el('.agent-events li'),files=el('.agent-file')
const detail=el('#agent-detail')
const selected=()=>detail.getAttribute('data-run')
const query=q=>el('#agent-query').fill(q)
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await click('agents')
 await entries.first().waitFor()
 assert.equal(await selected(),'payment')
 assert.deepEqual(await detail.locator('.agent-timing span').allInnerTexts(),['Подготовка 27 мс','Готовая сессия 12 мс','Первое действие 804 мс','Начало ответа 4,01 с','Всего 2 мин 1 с'])
 assert.equal(await runs.count(),9)
 assert.equal(await entries.count(),11)
 assert.match(await detail.innerText(),/src\/payments\/checkout.ts/)
 assert.doesNotMatch(await modal.innerText(),/Форма обратной связи/)
 await snap('agents')
 const search=entries.last().locator('.action-inspection')
 await search.locator('summary').click()
 assert.deepEqual(await search.locator('code').allTextContents(),['Ошибки при повторе платежа','https://docs.example.org/payments'])
 await click('agents-refresh')
 assert.equal(await search.evaluate(e=>e.open),true)
 await snap('history-inspection')
 await page.setViewportSize({width:760,height:590})
 await snap('agents-compact')
 for(const node of [modal,el('#agents-panel'),el('#agent-list'),el('#agent-scroll')]){
  assert.ok(await node.evaluate(e=>e.scrollWidth<=e.clientWidth+1),'Horizontal overflow '+node)
 }
 await page.setViewportSize({width:1340,height:850})
 await click('agents-tab:files')
 assert.equal(await files.count(),6)
 await files.first().locator('summary').click()
 assert.match(await files.first().innerText(),/Чтение файла/)
 assert.match(await files.first().innerText(),/Изменение файлов/)
 await snap('agents-files')
 await el('#agent-path-search input').fill('REPOSITORY')
 assert.equal(await files.count(),1)
 assert.match(await files.first().innerText(),/Поиск/)
 await click('agents-tab:errors')
 assert.equal(await entries.count(),1)
 assert.match(await entries.first().innerText(),/Код выхода 1/)
 await click('agents-tab:actions')
 await click('agents-path:0')
 assert.equal(await el('#agent-path-search input').inputValue(),'src/payments/checkout.ts')
 assert.equal(await files.count(),1)
 await click('agents-task')
 assert.equal(await runs.count(),2)
 await click('agents-project')
 await click('agents-filter:error')
 assert.equal(await runs.count(),2)
 await click('agents-filter:active')
 assert.equal(await runs.count(),0)
 await click('agents-filter:all')
 await query('Astra')
 assert.equal(await runs.count(),2)
 await query('Остатки')
 await runs.last().click()
 assert.equal(await selected(),'old')
 assert.equal(await detail.locator('.agent-timing').count(),0)
 assert.match(await detail.innerText(),/Архив/)
 assert.match(await detail.innerText(),/stock.ts/)
 assert.doesNotMatch(await detail.innerText(),/private.txt/)
 await click('close')

 await click('agents-message:1')
 assert.equal(await selected(),'analysis')
 assert.match(await detail.innerText(),/validate.ts/)
 await page.evaluate(()=>window.host.unsafe=true)
 await click('agents-refresh')
 assert.equal(await detail.locator('img').count(),0)
 assert.match(await detail.innerText(),/<img src=x>/)
 await page.evaluate(()=>window.host.unsafe=false)
 await click('agents-project')
 await query('Поиск по каталогу')
 await click('agents-chat')
 await page.locator('.heading h1').getByText('Поиск по каталогу').waitFor()
 await click('project:web')
 await click('agents')
 assert.equal(await runs.count(),1)
 assert.equal(await selected(),'web')
 assert.doesNotMatch(await modal.innerText(),/SHOP-|payments/)
 await click('close')

 await click('project:shop')
 await click('task:SHOP-043')
 await page.fill('#input','Проверь время ответа')
 await page.press('#input','Enter')
 await page.waitForFunction(()=>window.host.live!=null)
 await click('agents-task')
 await click('agents-filter:active')
 assert.equal(await runs.count(),1)
 const id=await page.evaluate(()=>window.host.live.runId)
 assert.equal(await selected(),id)
 await page.evaluate(()=>window.host.emit())
 await detail.getByText('src/live.ts',{exact:true}).waitFor()
 await page.evaluate(()=>{
  for(let i=0;i<232;i++)host.live.run.items.push({...host.live.run.items[0],files:['src/item-'+i+'.ts']})
  host.emit()
 })
 await detail.getByText('src/item-231.ts',{exact:true}).waitFor()
 assert.equal(await entries.count(),234)
 await click('agents-tab:files')
 await el('#agent-path-search input').fill('item-231')
 assert.equal(await files.count(),1)
 await files.first().locator('summary').click()
 await page.evaluate(()=>host.emit())
 await page.waitForFunction(()=>document.querySelector('[data-do="agents-tab:actions"] span')?.textContent==='235')
 assert.equal(await el('#agent-path-search input').inputValue(),'item-231')
 assert.equal(await el('.agent-file[open]').count(),1)
 await click('agents-stop')
 await el('#agent-meta .status.paused').or(el('#agent-list .agent-missing')).waitFor()
 assert.deepEqual(await page.evaluate(()=>window.host.stops),[{cwd:'/mock/shop',id:'SHOP-043',runId:id}])
 assert.doesNotMatch(await page.evaluate(()=>window.host.saved),/src\/live.ts/)
 assert.deepEqual(await page.evaluate(()=>window.host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Agent history, project and task scope, message links, files, legacy actions, live updates and stop: passed')
}catch(e){console.error(errors,(await page.locator('body').innerText()).slice(-1200));throw e}
finally{await browser.close()}
