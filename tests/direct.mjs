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
await page.clock.install({time:new Date('2026-12-22T13:00:00Z')})
await page.addInitScript(()=>{
 const project=(id,code)=>({id,code,cwd:'/workspace/'+id,name:id,mode:'auto',counter:0,tasks:[],pinned:[],
  memo:[{title:'Памятка',text:'Контрольный фрагмент памяти проекта',pinned:true}]})
 const fixture={pid:'cats',mode:'auto',projects:[project('cats','CAT'),project('docs','DOC')]}
 const models=['gpt-6.2-sol','gpt-6.3-astra','gpt-6-luna']
 const descriptions=['General purpose','Advanced software coding','Fast, efficient for simple tasks']
 const modelInfo=models.map((id,i)=>({id,isDefault:i===0,description:descriptions[i],defaultReasoningEffort:'medium',inputModalities:['text','image'],
  supportedReasoningEfforts:i===1?['low','medium','high','xhigh']:['low','medium','high']}))
 const host=window.host={runs:[],active:new Map(),opens:[],unexpected:[],lookups:[],polls:0}
 const graph={ready:true,nodes:1,hits:[]}
 const history=[]
 host.finish=(n,text)=>{
  const {resolve,thread}=host.active.get(n)
  host.active.delete(n)
  Object.assign(history[n-1],{state:'done',ended:Date.now()})
  resolve({text,thread,tokens:101,observations:[]})
 }
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return JSON.parse(sessionStorage.getItem('saved')||'null')||structuredClone(fixture)
   case 'save_state':sessionStorage.setItem('saved',JSON.stringify(d.data));return
   case 'list_skills':return {installed:[],items:[]}
   case 'graph_refresh':return graph
   case 'memory_find':host.lookups.push(d.cwd);return {hits:[],graph,semantic:{state:'ready'},total:0}
   case 'estimate_tokens':return Math.ceil(d.text.length/3)
   case 'inspect':return {auth:'chatgpt',modelInfo:structuredClone(modelInfo),models,quotaPolling:true,
    limits:{usedPercent:50,windowDurationMins:300}}
   case 'refresh_limits':
    host.polls++
    if(host.deferPoll)return new Promise(resolve=>host.release=resolve)
    return {usedPercent:72,windowDurationMins:300,secondaryUsedPercent:80,secondaryWindowDurationMins:10080}
   case 'open_cli':host.opens.push(d);return
   case 'launch':return new Promise(resolve=>{
    const {id:task,runId,agentRole:role,req}=d
    const n=host.runs.push({task,runId,role,...structuredClone(req)})
    const thread=req.thread||'thread-'+n
    const send=e=>d.events.onmessage(e)
    host.active.set(n,{thread,resolve,send})
    const action={kind:'activity',type:'command',id:'cmd'+n,text:'cargo test',state:'done',at:Date.now(),
     inspection:{command:'cargo test --lib stage_'+n}}
    history.push({task,runId,role,model:req.model,access:req.access,effort:req.effort,state:'active',started:Date.now(),
     count:1,files:0,errors:0,actions:[action]})
    send({kind:'thread',thread,reused:!!req.thread})
    send(action)
   })
   case 'agent_history':{
    const rows=history.filter((r,i)=>host.runs[i].cwd===d.cwd&&(!d.task||r.task===d.task)).reverse()
    if(d.run){
     const {actions,...run}=rows.find(r=>r.runId===d.run)
     return structuredClone({run,items:actions,total:actions.length})
    }
    return structuredClone({items:rows.map(({actions,...run})=>run),total:rows.length})
   }
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})

const modal=page.locator('dialog[open]')
const click=async cmd=>(await modal.isVisible()?modal:page).locator('[data-do="'+cmd+'"]:visible').first().click()
const snap=async file=>{if(process.env.SHOTS)await page.screenshot({animations:'disabled',path:resolve(process.env.SHOTS,file+'.png')})}
const send=async text=>{await page.fill('#input',text);await page.press('#input','Enter')}
const runs=()=>page.evaluate(()=>host.runs)
const waitRun=n=>page.waitForFunction(n=>host.runs.length===n,n)
const finish=(n,text)=>page.evaluate(([n,text])=>host.finish(n,text),[n,text])
const waitDone=id=>page.waitForFunction(id=>JSON.parse(sessionStorage.saved).projects.flatMap(p=>p.tasks).some(t=>t.id===id&&t.state==='done'&&!t.followups?.length),id)
const saved=()=>page.evaluate(()=>JSON.parse(sessionStorage.saved))
const quota=()=>page.innerText('#quota b')
async function manual(id,effort){
 await click('mode');await click('modeSet:direct')
 await page.selectOption('#direct-model',id)
 await page.locator('[name=direct-depth][value="'+effort+'"]').check()
 if(effort==='xhigh')await snap('direct-setup')
 await click('direct-save')
}
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 assert.equal(await quota(),'50%')
 const query='сделать быстренько задачу бота по котятам по породам с бд sqlite для тг просто все породы котят с сортировкой по регионам'
 const stages=['Хранение данных','Логика бота','Проверка результата']
 await page.fill('#input',query)
 assert.match(await page.innerText('#auto-route'),/Авто · 3 агента/)
 assert.equal(await page.locator('#route-graph .auto-team>div').count(),3)
 for(const title of stages)assert.ok((await page.innerText('#auto-route')).includes(title))
 await snap('bot-preview')
 await page.click('#auto-route')
 assert.deepEqual(await modal.locator('#team-editor .team-step').evaluateAll(rows=>rows.map(r=>r.dataset.kind)),['work','work','verify'])
 await click('ctx-back')
 assert.equal(await page.inputValue('#input'),query)
 assert.equal((await runs()).length,0)
 await page.press('#input','Enter')
 const replies=['Схема готова. Интерфейс CatBreedRepo.','Добавил команду /region и regionSort.','Проверил таблицы и выдачу.']
 for(let i=0;i<3;i++){
  await waitRun(i+1)
  assert.equal(await page.innerText('.team-progress .team-line.current strong'),stages[i])
  assert.equal(await page.locator('.team-progress .team-status.done').count(),i)
  const run=(await runs())[i]
  assert.ok(run.prompt.includes(query))
  for(const handover of replies.slice(0,i))assert.ok(run.prompt.includes(handover))
  if(i===1)await snap('bot-progress')
  await finish(i+1,replies[i])
 }
 await waitDone('CAT-001')
 const team=await runs()
 assert.ok(team.every(r=>r.task==='CAT-001'&&r.runId&&!r.thread))
 assert.equal(new Set(team.map(r=>r.runId)).size,3)
 assert.deepEqual(team.map(r=>r.role),['work','work','verify'])
 assert.deepEqual(team.map(r=>r.access),['project','project','read'])
 const task=(await saved()).projects[0].tasks[0]
 assert.equal(task.team.state,'done')
 assert.deepEqual(task.team.steps.map(s=>s.runId),team.map(r=>r.runId))
 assert.deepEqual(task.messages.filter(m=>m.role==='assistant').map(m=>m.runId),team.map(r=>r.runId))
 await click('team-results')
 assert.deepEqual(await modal.locator('.team-answer').allInnerTexts(),replies)
 await click('close')
 await click('agents-task')
 await modal.locator('#agent-scroll').waitFor()
 assert.equal(await modal.locator('.agent-entry').count(),3)
 assert.equal(await modal.locator('#agent-detail').getAttribute('data-run'),team[2].runId)
 assert.match(await modal.innerText('#agent-scroll'),/stage_3/)
 await snap('bot-history')
 await click('close')

 // Keep the first manual turn active while changing both model and depth.
 await click('new')
 const model='gpt-6.3-astra',effort='xhigh'
 await manual(model,effort)
 assert.match(await page.innerText('#auto-route'),/Без оркестратора/)
 assert.equal(await page.getAttribute('#input','placeholder'),'Напиши Codex…')
 const lookups=await page.evaluate(()=>host.lookups.length)
 const plain='Сравни список пород.\n\nОставь текущую таблицу.'
 await send(plain)
 await waitRun(4)
 const direct=(await runs())[3]
 assert.equal(direct.model,model)
 assert.equal(direct.effort,effort)
 assert.equal(direct.prompt,plain)
 assert.equal(direct.memory,false)
 assert.deepEqual(direct.projectSkills,[])
 assert.equal(direct.thread,null)
 assert.equal(await page.evaluate(()=>host.lookups.length),lookups)
 await page.evaluate(()=>host.active.get(4).send({kind:'limits',update:{usedPercent:61,windowDurationMins:300}}))
 assert.equal(await quota(),'39%')
 await page.clock.fastForward(61000)
 assert.ok(await page.evaluate(()=>host.polls>0))
 assert.equal(await quota(),'20%')
 await page.click('#quota [data-do=account]')
 assert.match(await modal.innerText('#account-body'),/5 ч · осталось 28%/)
 assert.match(await modal.innerText('#account-body'),/Неделя · осталось 20%/)
 await snap('updated-limits')
 await click('close')
 // A delayed poll must not overwrite more recent streaming events.
 await page.evaluate(()=>host.deferPoll=true)
 await page.clock.fastForward(61000)
 await page.waitForFunction(()=>!!host.release)
 await page.evaluate(()=>{
  host.active.get(4).send({kind:'limits',update:{usedPercent:86}})
  host.release({usedPercent:10})
  host.deferPoll=false
 })
 assert.equal(await quota(),'14%')
 const queued='Теперь выведи только названия.'
 await send(queued)
 await page.locator('.followup').waitFor()
 const follow=(await saved()).projects[0].tasks.find(t=>t.id==='CAT-002').followups[0]
 assert.equal(follow.mode,'direct')
 assert.deepEqual(follow.choice,{id:model,effort})
 await click('new')
 const independent='Дай определение SQLite.'
 await send(independent)
 await page.locator('.queue-card').waitFor()
 const pending=(await saved()).projects[0].tasks.find(t=>t.id==='CAT-003').pending
 assert.equal(pending.mode,'direct')
 assert.deepEqual(pending.choice,{id:model,effort})
 await click('new')
 await manual('gpt-6.2-sol','low')
 await click('project:docs')
 assert.match(await page.innerText('.compose [data-do=mode]'),/Авто/)
 await send('Покажи структуру файлов')
 await waitRun(5)
 assert.equal((await runs())[4].cwd,'/workspace/docs')
 assert.equal(await page.innerText('[data-do=active-runs] b'),'2')
 await click('active-runs')
 assert.equal(await modal.locator('[data-do^="run-jump:"]').count(),3)
 await snap('two-projects')
 await click('run-jump:CAT-002')
 assert.match(await page.innerText('.compose [data-do=mode]'),/Codex/)
 await click('active-runs');await click('run-jump:DOC-001')
 await finish(4,'Сравнение готово.')
 await waitRun(6)
 const next=(await runs())[5]
 assert.equal(next.model,model)
 assert.equal(next.effort,effort)
 assert.equal(next.thread,'thread-4')
 assert.equal(next.prompt,queued)
 assert.equal(next.cwd,'/workspace/cats')
 assert.equal(next.task,'CAT-002')
 assert.equal(next.memory,false)
 assert.notEqual(next.runId,direct.runId)
 assert.equal((await saved()).pid,'docs')
 await finish(5,'В каталоге один файл.');await finish(6,'Сиамская.')
 await waitRun(7)
 const separate=(await runs())[6]
 assert.equal(separate.model,model)
 assert.equal(separate.effort,effort)
 assert.equal(separate.task,'CAT-003')
 assert.equal(separate.prompt,independent)
 assert.equal(separate.cwd,'/workspace/cats')
 assert.equal(separate.thread,null)
 assert.equal(separate.memory,false)
 await finish(7,'SQLite — встроенная СУБД.')
 await waitDone('CAT-003')
 await waitDone('CAT-002');await waitDone('DOC-001')
 await click('project:cats')
 assert.deepEqual((await saved()).projects[0].direct,{id:'gpt-6.2-sol',effort:'low'})
 await click('new')
 await click('access');await click('permit:read')
 await click('mode');await click('terminal')
 assert.match(await modal.innerText('p:last-of-type'),/только чтение/)
 await page.keyboard.press('Escape')
 assert.deepEqual(await page.evaluate(()=>host.opens),[])
 await click('mode');await click('terminal')
 assert.deepEqual(await page.evaluate(()=>host.opens),[])
 await click('terminal-launch')
 assert.deepEqual(await page.evaluate(()=>host.opens),[{cwd:'/workspace/cats',readOnly:true}])
 assert.equal((await runs()).length,7)
 assert.deepEqual(await page.evaluate(()=>host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Auto team, history, direct Codex, concurrent queues, rolling limits and explicit CLI launch passed.')
}catch(e){
 console.error(await page.evaluate(()=>({body:document.body.innerText.slice(-1300),unexpected:host.unexpected,runs:host.runs.length})),errors)
 throw e
}finally{await browser.close()}
