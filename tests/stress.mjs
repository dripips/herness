import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright-core'

const dist=resolve(process.env.HERNESS_STRESS_DIST||'dist')
const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1360,height:840},locale:'ru-RU'})
page.setDefaultTimeout(5000)
const errors=[]
page.on('pageerror',err=>errors.push(String(err)))
// Expose the actual in-scope planner in this browser only. Do not copy its
// rules into tests or write any test hooks into the shipped application.
const app=readFileSync(resolve(dist,'app.js'),'utf8').replace('init().catch(fail)',`
window.probe={selectRoute,accountSnapshot,inspectCodex,phoneTimeline,phoneEvents,board,
 get account(){return account},get current(){return task()},get db(){return db},live}
init().catch(fail)`)
await page.route('**/*',route=>{
 const url=new URL(route.request().url())
 if(url.protocol!=='file:'){errors.push(url.origin);return route.abort()}
 if(url.pathname.endsWith('/app.js'))return route.fulfill({contentType:'text/javascript',body:app})
 return route.continue()
})
await page.addInitScript(()=>{
 const projects=['parcel','studio','parcel/bot'].map((name,i)=>({
  id:['parcel','studio','nested'][i],name,code:['PAR','ART','BOT'][i],cwd:'/fixture/'+name,
  tasks:[],mode:'auto',counter:0,memo:[{title:'Памятка',text:'PIN_'+name,pinned:true}],pinned:[]
 }))
 const model=(id,description,extra={})=>({id,description,defaultReasoningEffort:'medium',
  inputModalities:['text'],supportedReasoningEfforts:['low','medium','high'],...extra})
 const info=[
  model('code','Fast coding and software developer'),
  model('think','Most capable reasoning, complex tasks',{isDefault:true,supportedReasoningEfforts:['low','medium','high','xhigh']}),
  model('swift','Fast and efficient simple tasks'),
  model('vision','Visual understanding, screenshots',{inputModalities:['text','image'],supportedReasoningEfforts:['medium','high']})
 ]
 const h=window.host={runs:[],active:new Map(),events:[],unhandled:[],stops:[],answers:[],reads:[],info,
  limits:{usedPercent:22,secondaryUsedPercent:30},history:[],inspections:0}
 const snapshot=()=>structuredClone({auth:'chatgpt',modelInfo:info,models:info.map(m=>m.id),limits:h.limits,quotaPolling:true})
 const state=(n,status)=>{
  const run=h.history[n-1]
  run.state=status
  run.ended=Date.now()
  h.active.delete(n)
 }
 h.finish=(n,text)=>{
  const {resolve,thread}=h.active.get(n)
  state(n,'done')
  resolve({thread,tokens:n*1000,text,observations:[]})
 }
 h.fail=(n,msg='Ошибка исполнителя')=>{
  const {reject}=h.active.get(n)
  state(n,'error')
  reject(Error(msg))
 }
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return JSON.parse(sessionStorage.getItem('saved')||'null')||{mode:'auto',pid:'parcel',projects}
   case 'save_state':sessionStorage.saved=JSON.stringify(d.data);return
   case 'inspect':{
    h.inspections++
    const response=snapshot()
    if(h.deferInspect){h.deferInspect=false;await new Promise(r=>h.inspected=r)}
    return response
   }
   case 'refresh_limits':return structuredClone(h.limits)
   case 'estimate_tokens':return Math.ceil(d.text.length/4)
   case 'list_skills':return []
   case 'graph_refresh':return {ready:true,nodes:1}
   case 'memory_find':h.reads.push(d.cwd);return {hits:[],graph:{hits:[]}}
   case 'launch':return new Promise((resolve,reject)=>{
    const {id:task,runId,agentRole:role,req}=d
    const n=h.runs.push({task,runId,role,...structuredClone(req)})
    const thread=req.thread||'thread-'+n
    const emit=event=>d.events.onmessage(event)
    h.active.set(n,{resolve,reject,thread})
    h.events.push(emit)
    const activity={kind:'activity',type:'command',id:'cmd',state:'done',text:'Проверка шага '+n,
      inspection:{command:'fixture --step '+n},at:Date.now()}
    h.history.push({task,runId,role,model:req.model,effort:req.effort,access:req.access,state:'active',
      started:Date.now(),count:1,files:0,errors:0,items:[activity]})
    emit({kind:'thread',thread,reused:!!req.thread})
    emit(activity)
   })
   case 'agent_history':{
    const rows=h.history.filter((r,i)=>h.runs[i].cwd===d.cwd&&(!d.task||r.task===d.task)).reverse()
    if(d.run){
     const {items,...run}=rows.find(r=>r.runId===d.run)
     return structuredClone({run,items,total:items.length})
    }
    return structuredClone({items:rows.map(({items,...run})=>run),total:rows.length})
   }
   case 'answer_question':h.answers.push(d);return
   case 'stop':{
    h.stops.push(d)
    const n=h.runs.findIndex(r=>r.runId===d.runId&&r.task===d.id&&r.cwd===d.cwd)+1
    if(!h.active.has(n))throw Error('Incorrect stop scope')
    h.fail(n,'Отмена')
    return
   }
   default:h.unhandled.push(cmd);throw Error(cmd)
  }
 }}}
})
const input=page.locator('#input')
const modal=page.locator('dialog[open]')
const click=async cmd=>(await modal.isVisible()?modal:page).locator('[data-do="'+cmd+'"]:visible').first().click()
const send=async text=>{await input.fill(text);await input.press('Enter')}
const runs=()=>page.evaluate(()=>host.runs)
const waitRun=n=>page.waitForFunction(n=>host.runs.length>=n,n)
const finish=(n,text='Завершено '+n)=>page.evaluate(([n,text])=>host.finish(n,text),[n,text])
const waitState=(task,state)=>page.waitForFunction(([task,state])=>JSON.parse(sessionStorage.saved).projects.flatMap(p=>p.tasks)
 .some(t=>t.id===task&&t.state===state),[task,state])
const getTask=task=>page.evaluate(task=>JSON.parse(sessionStorage.saved).projects.flatMap(p=>p.tasks).find(t=>t.id===task),task)
const emit=(n,event)=>page.evaluate(([n,event])=>host.events[n-1](event),[n,event])
const fixtureURL=pathToFileURL(resolve(dist,'index.html')).href
const checkRoutes=async()=>{
 const tests=[
  ['Исправь двойное списание при оплате','review','high'],
  ['Одним агентом исправь двойное списание при оплате','solo','high'],
  ['Без делегирования исправь списание при оплате','solo','high'],
  ['Не запускай других агентов. Исправь миграцию данных','solo','high'],
  ['Fix duplicate payments with a single agent','solo','high'],
  ['Измени схему оплаты без ревью','solo','high'],
  ['Проверь миграцию без изменений','solo','high'],
  ['Исправь опечатку в сообщении об оплате','solo','low'],
  ['Сделай API и интерфейс для заказов','team','medium'],
  ['Как создать API и интерфейс?','solo'],
  ['Расскажи, как реализовать Telegram-бота с SQLite','solo'],
  ['Составь план, как добавить API и UI без написания кода','solo'],
  ['Создай Telegram-бота с базой данных SQLite','team'],
  ['Объясни, как сделать бота с SQLite','solo'],
  ['Сделай API и UI самостоятельно','solo'],
  ['Сделай API и UI без агентов','solo'],
  ['Сделай API и UI. Никаких дополнительных агентов','solo'],
  ['Add an API and UI without agents','solo'],
  ['How do I build a backend and UI?','solo'],
  ['Create an API and UI','team'],
  ['Сделай UI и API для оплаты','team','high'],
  ['Кратко опиши что уже сделано в API и UI','solo'],
  ['Где находится обработчик заказа?','solo','low'],
  ['Найди причину гонки и исправь её','review','high'],
  ['Исправь опечатку в форме, затем устрани двойное списание','review','high']
 ]
 const results=await page.evaluate(tests=>tests.map(([text])=>{
  const r=probe.selectRoute(text,{access:'project',messages:[]},'auto')
  return [r.team?'team':r.reviewer?'review':'solo',r.effort]
 }),tests)
 const failures=tests.flatMap(([text,kind,effort],i)=>{
  const [picked,depth]=results[i]
  return kind===picked&&(!effort||depth===effort)?[]:[{text,kind,picked,effort,depth}]
 })
 assert.deepEqual(failures,[])
}
async function catalogueMatrix(){
 const result=await page.evaluate(()=>{
  const initial=probe.account
  const limits=[undefined,{usedPercent:79},{usedPercent:80},{usedPercent:98},
   {usedPercent:2,secondaryUsedPercent:80},{usedPercent:100,secondaryUsedPercent:30}]
  const depths=[null,['low'],['xhigh'],['minimal','ultra','persistent']]
  const split='Сделай API и UI'
  const cases=[split,'Исправь двойную оплату','Где хранится статус заказа?','Проверь код','Найди причину гонки','Объясни, как создать API и UI']
  let count=0
  try{
   // Every nonempty subset of the four fixture models, including catalogues
   // with no image-capable model or no ordinary low/medium/high effort.
   for(let mask=1;mask<16;mask++)for(const levels of depths)for(const limit of limits){
    const modelInfo=initial.modelInfo.filter((m,i)=>mask&(1<<i)).map(m=>levels?
     {...m,supportedReasoningEfforts:levels,defaultReasoningEffort:levels[0]}:m)
    probe.accountSnapshot({...initial,modelInfo,models:modelInfo.map(m=>m.id),limits:limit})
    for(const text of cases)for(const mode of ['auto','eco','deep'])for(const image of [false,true]){
     count++
     const available=modelInfo.filter(m=>!image||m.inputModalities.includes('image'))
     let plan
     try{
      plan=probe.selectRoute(text,{access:'project',messages:[]},mode,image?[{kind:'image'}]:[])
     }catch(e){
      if(!available.length&&String(e).includes('изображений'))continue
      throw e
     }
     const fixture=JSON.stringify({mask,levels,limit,text,mode,image,plan})
     const valid=(id,depth)=>available.find(m=>m.id===id)?.supportedReasoningEfforts.includes(depth)
     if(!valid(plan.id,plan.effort)||plan.team?.steps.some(s=>!valid(s.model,s.effort)))throw Error(fixture)
     if(plan.reviewer&&!available.some(m=>m.id===plan.reviewer))throw Error(fixture)
     if(mode==='eco'&&plan.reviewer||mode==='deep'&&!plan.reviewer)throw Error(fixture)
     const shouldSplit=mode==='auto'&&text===split&&!!limit&&Math.max(limit.usedPercent,limit.secondaryUsedPercent||0)<80
     if(!!plan.team!==shouldSplit)throw Error(fixture)
    }
   }
  }finally{probe.accountSnapshot(initial)}
  return count
 })
 assert.equal(result,12960)
}
async function reset(){
 assert.equal(await page.evaluate(()=>host.active.size),0)
 assert.deepEqual(await page.evaluate(()=>host.unhandled),[])
 await page.evaluate(()=>sessionStorage.clear())
 await page.reload()
 await page.waitForFunction(()=>window.probe?.account?.models?.length===4)
}
async function handover(){
 await send('Создай API и интерфейс для корзины')
 await waitRun(1)
 await emit(1,{kind:'activity',id:'plan',type:'plan',steps:[{step:'Добавить формат ответа',status:'inProgress'}]})
 await emit(1,{kind:'observation',activity:'tests',text:'SPEC-1 успешно',test:{exit:0,direct:true}})
 await finish(1,'Первый агент — API-FIXTURE')
 await waitRun(2)
 assert.match((await runs())[1].prompt,/API-FIXTURE.*SPEC-1/)
 await emit(1,{kind:'delta',text:'LATE-OLD-CHANNEL'})
 await emit(2,{kind:'delta',text:'Текущая фаза'})
 assert.equal(await page.evaluate(()=>probe.live.get('PAR-001').partial),'Текущая фаза')
 await finish(2,'Второй агент — UI-FIXTURE')
 await waitRun(3)
 assert.match((await runs())[2].prompt,/API-FIXTURE.*UI-FIXTURE/)
 await emit(3,{kind:'activity',type:'command',id:'shell',state:'error',text:'Команда в терминале',detail:'Код выхода 1'})
 await finish(3,'В проверке найдено расхождение FINAL-FIXTURE')
 await waitState('PAR-001','done')
 const first=await runs()
 assert.deepEqual(first.map(r=>[r.role,r.access]),[['work','project'],['work','project'],['verify','read']])
 const task=await getTask('PAR-001')
 assert.deepEqual(task.team.steps.map(s=>s.runId),first.map(r=>r.runId))
 assert.deepEqual(task.team.steps.map(s=>s.tokens),[1000,2000,3000])
 assert.equal(task.thread,'thread-1')
 assert.equal(task.messages.at(-1).checkWarning,true)
 assert.equal(task.team.steps[2].checkWarning,true)
 assert.equal(await page.evaluate(()=>probe.db.inbox[0].kind),'error')
 const displayed=await page.evaluate(()=>{
  const p=probe.db.projects[0],t=p.tasks.find(t=>t.id==='PAR-001')
  const view=probe.phoneTimeline(p,t,{access:'project'},{})
  const container=document.createElement('div')
  container.innerHTML=probe.board(p)
  return [view.task.state,view.steps.at(-1).state,view.messages.at(-1).step,probe.phoneEvents(p)[0].state,
   container.querySelector('.ticket').closest('.column').querySelector('h2').textContent]
 })
 assert.deepEqual(displayed.slice(0,4),['error','error','Последняя команда проверки завершилась с ошибкой.','error'])
 assert.match(displayed[4],/Внимание/)
 assert.equal(await page.locator('[data-do="task:PAR-001"] .state.error').count(),1)
 await page.locator('.heading .status.waiting').waitFor()
 assert.match(await page.innerText('.heading'),/Ошибка проверки/)
 assert.match(await page.innerText('.check-warning'),/Последняя команда/)
 assert.equal(await page.locator('.team-progress .team-status.error').count(),1)
 await click('team-results')
 assert.match(await modal.innerText('#team-results'),/команда проверки завершилась с ошибкой/)
 await click('close')
 if(process.env.SHOTS)await page.screenshot({path:resolve(process.env.SHOTS,'check-warning.png')})
 await click('agents-task')
 await modal.locator('#agent-scroll').waitFor()
 assert.equal(await modal.locator('.agent-entry').count(),3)
 assert.equal(await modal.locator('#agent-detail').getAttribute('data-run'),first[2].runId)
 await click('close')
 await send('Исправь замечание проверяющего')
 await waitRun(4)
 const next=(await runs())[3]
 assert.equal(next.thread,'thread-1')
 assert.equal(next.prompt.split('FINAL-FIXTURE').length,2,'Last independent answer must reach the original worker once')
 assert.doesNotMatch(next.prompt,/API-FIXTURE|LATE-OLD-CHANNEL/)
 await finish(4)
 await waitState('PAR-001','done')
 await click('new')
 await send('Исправь двойное списание при оплате')
 await waitRun(5)
 await finish(5,'PRIMARY-PAYMENT')
 await waitRun(6)
 await page.evaluate(()=>host.fail(6,'Ошибка ревью'))
 await waitState('PAR-002','error')
 await click('retryReview')
 await waitRun(7)
 const retry=(await runs())[6]
 assert.equal(retry.role,'review')
 assert.equal(retry.thread,null)
 assert.equal(retry.access,'read')
 assert.match(retry.prompt,/PRIMARY-PAYMENT/)
 await emit(7,{kind:'activity',type:'command',id:'initial',state:'error',text:'Первый запуск'})
 await emit(7,{kind:'activity',type:'command',id:'retry',state:'done',text:'Повтор'})
 await finish(7,'Нужна проверка REVIEW-FIXTURE')
 await waitState('PAR-002','done')
 assert.equal((await getTask('PAR-002')).messages.at(-1).checkWarning,undefined)
 await page.locator('.heading .status.done').waitFor()
 await input.fill('Исправь замечания')
 await click('context')
 const previous=modal.locator('[data-kind=archive] input')
 await previous.waitFor()
 assert.equal(await previous.count(),1)
 await click('ctx-prompt')
 assert.match(await modal.locator('#ctx-raw').innerText(),/REVIEW-FIXTURE/)
 await click('ctx-prompt')
 await previous.uncheck()
 await click('ctx-send')
 await waitRun(8)
 const edited=(await runs())[7]
 assert.equal(edited.thread,'thread-5')
 assert.doesNotMatch(edited.prompt,/REVIEW-FIXTURE|PRIMARY-PAYMENT/)
 await finish(8)
 await waitState('PAR-002','done')
}
async function concurrentQuota(){
 await send('Создай API и интерфейс доставки')
 await waitRun(1)
 await click('project:nested')
 await send('Подготовь список файлов')
 assert.equal((await runs()).length,1)
 assert.equal(await input.inputValue(),'Подготовь список файлов')
 await click('project:studio')
 await send('Прочитай readme и опиши модули')
 await waitRun(2)
 await page.evaluate(()=>host.deferInspect=true)
 await finish(1,'Сервер готов QUOTA-FIRST')
 await page.waitForFunction(()=>!!host.inspected)
 await emit(2,{kind:'limits',update:{secondaryUsedPercent:95}})
 assert.equal(await page.innerText('#quota b'),'5%')
 await page.evaluate(()=>host.inspected())
 await page.waitForFunction(()=>host.runs.length>2||probe.db.projects[0].tasks[0].state==='paused')
 assert.equal(await page.innerText('#quota b'),'5%','Late inspection must not overwrite live usage from another project')
 assert.equal((await runs()).length,2,'Do not start a team stage below the reserve')
 const paused=await getTask('PAR-001')
 assert.equal(paused.team.state,'paused')
 assert.equal(paused.team.steps[0].state,'done')
 await finish(2,'Независимый проект готов')
 await waitState('ART-001','done')
 await click('project:parcel')
 await click('team-resume')
 await page.locator('#team-editor').waitFor()
 assert.equal(await page.locator('#team-editor .team-step').count(),2)
 await click('ctx-send')
 await waitRun(3)
 assert.match((await runs())[2].prompt,/QUOTA-FIRST/)
 await finish(3,'Второй этап готов')
 await waitRun(4)
 await finish(4,'Проверено')
 await waitState('PAR-001','done')
 assert.deepEqual((await getTask('PAR-001')).team.steps.map(s=>s.state),['done','done','done'])
}
async function manual(model,depth){
 await click('mode')
 await click('modeSet:direct')
 await page.selectOption('#direct-model',model)
 await page.locator('[name=direct-depth][value="'+depth+'"]').check()
 await click('direct-save')
}
async function directQueue(){
 await manual('think','xhigh')
 const raw='Исправь двойную оплату и создай API и UI.\n\nТочный ввод.'
 await send(raw)
 await waitRun(1)
 const first=(await runs())[0]
 assert.deepEqual([first.model,first.effort,first.prompt,first.memory],['think','xhigh',raw,false])
 assert.equal(await page.evaluate(()=>host.reads.length),0)
 const later='Проверь повторное списание'
 await input.fill(later)
 await click('context')
 await click('ctx-send')
 await page.locator('.followup').waitFor()
 await manual('code','low')
 await page.evaluate(async()=>{
  host.info[1].supportedReasoningEfforts=['low','medium','high']
  await probe.inspectCodex()
 })
 await finish(1)
 await page.waitForFunction(()=>host.runs.length>1||probe.current.followups?.[0]?.paused)
 assert.equal((await runs()).length,1,'A confirmed manual depth must not be changed after queueing')
 const queued=(await getTask('PAR-001')).followups[0]
 assert.equal(queued.paused,true)
 assert.deepEqual(queued.choice,{id:'think',effort:'xhigh'})
 await click('followup-edit:'+queued.seq)
 assert.equal(await input.inputValue(),later)
 await manual('code','low')
 await input.press('Enter')
 await click('ctx-send')
 await waitRun(2)
 assert.deepEqual((await runs()).map(x=>[x.model,x.effort,x.thread,x.prompt]),[
  ['think','xhigh',null,raw],['code','low','thread-1',later]
 ])
 await finish(2)
 await waitState('PAR-001','done')
}
async function interruption(){
 await send('Реализуй API и интерфейс')
 await waitRun(1)
 await send('Дополнительное сообщение номер два')
 await page.locator('.followup').waitFor()
 await click('new')
 await send('Отдельная задача')
 await page.locator('.queue-card').waitFor()
 await click('active-runs')
 await click('run-jump:PAR-001')
 await finish(1,'Первый результат')
 await waitRun(2)
 const ask={kind:'question',key:'q',questions:[{id:'type',question:'Какой цвет?',isOther:true,options:[{label:'Зелёный'}]}]}
 await emit(2,ask)
 const group=page.locator('.question-card')
 await group.locator('textarea').fill('Бирюзовый')
 await click('answer')
 await emit(2,{kind:'answerError',key:'q',text:'Повтори ответ'})
 assert.equal(await group.locator('textarea').inputValue(),'Бирюзовый')
 await group.locator('input').check()
 await click('answer')
 assert.deepEqual(await page.evaluate(()=>host.answers.map(a=>a.answer.answers.type)),['Бирюзовый','Зелёный'])
 await emit(2,{kind:'resolved',key:'q'})
 await click('stop')
 await waitState('PAR-001','paused')
 const task=await getTask('PAR-001')
 assert.deepEqual(task.team.steps.map(s=>s.state),['done','paused','pending'])
 assert.equal(task.followups[0].paused,true)
 assert.equal((await getTask('PAR-002')).state,'paused')
 assert.equal((await runs()).length,2)
 assert.deepEqual(await page.evaluate(()=>host.stops),[{id:'PAR-001',cwd:'/fixture/parcel',runId:(await runs())[1].runId}])
 await page.reload()
 await page.locator('.followup.paused').waitFor()
 assert.equal((await runs()).length,0)
}
try{
 await page.goto(fixtureURL)
 await page.waitForFunction(()=>window.probe?.account?.models?.length===4)
 await checkRoutes()
 await catalogueMatrix()
 await directQueue()
 await reset()
 await interruption()
 await reset()
 await handover()
 await reset()
 await concurrentQuota()
 assert.deepEqual(errors,[])
 assert.deepEqual(await page.evaluate(()=>host.unhandled),[])
 console.log('Stress passed · routing, concurrent queues, staged handover, budgets, error and cancellation')
}catch(e){
 console.error('Stress state',errors,await page.evaluate(()=>({body:document.body.innerText.slice(-580),unhandled:host.unhandled,
  runs:host.runs.map(r=>[r.task,r.model,r.effort,r.role]),active:[...host.active.keys()]})))
 throw e
}finally{await browser.close()}
