// A desktop renders the shipped UI. The second, freshly generated device
// speaks the phone's desk protocol through the real native link and relay.
// Only the two synthetic project folders and the Codex worker are fixtures.
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {harness} from './link-harness.mjs'

const {a:desktop,b:phone,errors,token,url,close}=await harness()
const nonce=()=>randomBytes(16).toString('hex')
const state=()=>desktop.evaluate(()=>JSON.parse(sessionStorage.saved))
const jobs=()=>desktop.evaluate(()=>testbed.history)
const waitForRun=id=>desktop.waitForFunction(key=>testbed.running.has(key),id)
const finish=async(id,text)=>{
 await desktop.evaluate(([key,answer])=>testbed.finish(key,false,answer),[id,text])
 await desktop.waitForFunction(key=>JSON.parse(sessionStorage.saved).projects[0].tasks.find(t=>t.id===key)?.state==='done',id)
}
const native=req=>phone.evaluate(r=>window.nativeLink(r),req)
const click=async cmd=>{
 await desktop.locator('[data-do^="link-'+cmd+'"]:visible').first().click()
 await desktop.locator('#link-panel[aria-busy]').waitFor({state:'hidden'})
}
let target,session,hello,key,cursor=0
const send=payload=>native({op:'send',to:target,data:{v:1,at:Date.now(),session,...payload}})
async function collect(){
 const page=await native({op:'poll',after:cursor})
 cursor=page.cursor
 const messages=page.messages.map(({from,data})=>{
  assert.equal(from,target)
  assert.equal(data.v,1)
  if(session)assert.equal(data.session,session)
  if(data.type==='hello')hello=data
  return data
 })
 return messages
}
// Forced sync generates five HTTP calls, including a heartbeat. Keep this
// synthetic burst within the stock relay's 150 + 20 per second request budget.
let nextSlot=0
async function request(action,params={},options={}){
 const remaining=nextSlot-performance.now()
 if(remaining>0)await delay(remaining)
 nextSlot=performance.now()+165
 const id=options.id||nonce()
 await send({type:'desk',key:options.key||key,lease:hello.lease,request:id,action,params})
 await click('sync')
 const results=(await collect()).filter(m=>m.type==='deskResult'&&m.request===id)
 if(options.silent){
  assert.deepEqual(results,[],action+' should be ignored without a grant')
  return
 }
 assert.equal(results.length,1,action+' response count for '+(params.task||'new')+' '+(await desktop.locator('#link-error').textContent()))
 const result=results[0]
 assert.equal(result.key,key)
 assert.equal(result.action,action)
 if(options.error){
  assert.match(result.error,options.error)
  assert.equal(result.data,undefined)
  return
 }
 assert.equal(result.error,undefined,action+' failed: '+result.error)
 return result.data
}
const chat=task=>request('chat',{task})
const say=(text,extra={})=>({mode:'eco',text,...extra})
const remove=async()=>{
 await click('remove:')
 await collect()
 assert.deepEqual(hello.projects,[])
}
async function grant(access,companion,forge=false){
 await click('grant')
 assert.equal(await desktop.isChecked('#link-companion'),false)
 assert.equal(await desktop.isChecked('#link-forge'),false)
 await desktop.selectOption('#link-folder','one')
 await desktop.selectOption('#link-access',access)
 await desktop.check('#link-consent')
 if(companion)await desktop.check('#link-companion')
 if(forge)await desktop.check('#link-forge')
 await click('allow')
 await collect()
 assert.equal(hello.projects.length,1)
 const g=hello.projects[0]
 key=g.key
 assert.equal(g.access,access)
 assert.equal(!!g.companion,companion)
 assert.equal(!!g.forge,forge)
 if(companion){
  assert.ok(g.events.length<=8)
  for(const event of g.events){
   assert.deepEqual(Object.keys(event).sort(),['id','rev','state','sync'])
   assert.ok(Number.isSafeInteger(event.sync)&&event.sync>=1)
   assert.doesNotMatch(event.id,/BS-03[234]|EX-/)
  }
 }else assert.equal(g.events,undefined)
 assert.equal(JSON.stringify(hello).includes('/tmp/'),false)
}
try{
 // An existing chat, a full page of history and several protected records.
 await desktop.evaluate(()=>{
  const data=JSON.parse(sessionStorage.saved)
  const p=data.projects[0]
  data.mode='eco'
  p.tasks=Array.from({length:34},(_,i)=>{
   const id='BS-'+String(i+1).padStart(3,'0')
   return {id,title:'Задача '+id,state:'done',access:i?'read':'project',thread:'thread-'+id,log:[],messages:[]}
  })
  p.tasks[0].messages=Array.from({length:36},(_,i)=>({role:i%2?'assistant':'user',text:'Строка '+i,time:'10:00'}))
  Object.assign(p.tasks[31],{private:true,title:'private-only'})
  Object.assign(p.tasks[32],{portable:{kind:'task'},title:'portable-only'})
  Object.assign(p.tasks[33],{remote:{closed:true},title:'remote-only'})
  p.counter=p.tasks.length
  p.sel=p.tasks[0].id
  data.projects.push({id:'extra',cwd:'/tmp/extra',code:'EX',counter:1,name:'Другой проект',memo:[],pinned:[],tasks:[
   {id:'EX-001',title:'other-project-only',messages:[],state:'done',access:'read',log:[]}
  ]})
  sessionStorage.saved=JSON.stringify(data)
 })
 await desktop.reload()
 await desktop.fill('#input','Проверь список заказов')
 await desktop.press('#input','Enter')
 await waitForRun('BS-001')
 await desktop.evaluate(()=>{
  const emit=testbed.running.get('BS-001').events.onmessage
  emit({kind:'activity',type:'plan',id:'p',steps:[{step:'Сверка заказов',status:'inProgress'}]})
  emit({kind:'activity',type:'command',id:'c',state:'done',operation:'read',text:'Чтение',inspection:{command:'rg orders src'},files:['src/orders.ts','../private','.env'],output:'private-output'})
  emit({kind:'activity',type:'search',id:'s',state:'done',text:'Поиск',inspection:{queries:['orders docs'],urls:['https://example.org/help']}})
  emit({kind:'delta',text:'Сверяю записи /tmp/one password=example-only'})
 })
 await click('open')
 await desktop.fill('#link-url',url)
 await desktop.click('[data-do="link-method:key"]')
 await desktop.fill('#link-token',token)
 await click('configure')
 await native({op:'configure',url,token})
 await click('invite')
 const parts=(await desktop.inputValue('#link-code')).split('.')
 target=parts[1]
 await send({type:'join',nonce:parts[2],name:'Телефон'})
 await click('sync')
 await click('accept')
 const paired=(await collect()).find(m=>m.type==='paired')
 assert.equal(paired.nonce,parts[2])
 session=paired.session
 await send({type:'hello',control:1,lease:nonce(),projects:[],platform:'iOS',name:'Телефон',version:'1.0',ready:true})
 await click('sync')
 await collect()
 await click('peer:')
 await grant('read',false)
 await click('back')
 assert.match(await desktop.innerText('.link-peer'),/Нет проектов на телефоне/)
 await click('peer:')
 assert.doesNotMatch(await desktop.innerText('#link-panel'),/На другом компьютере/)
 await request('tasks',{},{silent:true})
 await request('send',say('Нет доступа'),{silent:true})
 await remove()
 await grant('read',true)
 await click('back')
 assert.match(await desktop.innerText('.link-peer'),/На телефоне · 1 проект/)
 await click('peer:')
 const list=await request('tasks')
 const {sync:initialSync,...running}=hello.projects[0].events[0]
 assert.ok(Number.isSafeInteger(initialSync)&&initialSync>=1)
 assert.deepEqual(running,{id:'BS-001',state:'active',rev:37})
 assert.equal(list.total,31)
 assert.equal(list.tasks.length,30)
 assert.equal(list.busy,true)
 assert.equal(list.tasks[0].id,'BS-001')
 assert.equal(list.tasks[0].control,false)
 assert.equal(list.tasks[1].control,true)
 assert.equal(list.tasks[0].state,'active')
 assert.equal(list.tasks[0].access,'project')
 assert.doesNotMatch(JSON.stringify(list),/-only|thread-|\/tmp\//)
 assert.equal((await request('tasks',{offset:30})).tasks[0].id,'BS-031')
 for(const task of ['BS-032','BS-033','BS-034','EX-001'])await request('chat',{task},{error:/доступ/})
 const pc=await chat('BS-001')
 assert.equal(pc.messages.length,18)
 assert.equal(pc.before,19)
 assert.match(pc.messages.at(-1).text,/заказов/)
 const previous=await request('chat',{task:'BS-001',before:pc.before})
 assert.equal(previous.messages.at(-1).index,pc.messages[0].index-1)
 assert.equal(pc.plan[0].step,'Сверка заказов')
 assert.match(pc.partial,/Сверяю записи/)
 assert.doesNotMatch(JSON.stringify(pc),/example-only|private-output|\.env|\.\.\/|thread-|\/tmp\//)
 assert.equal(pc.rows.find(r=>r.type==='command').detail,'rg orders src')
 assert.match(pc.rows.find(r=>r.type==='search').detail,/orders docs/)
 await desktop.evaluate(()=>testbed.question('BS-001'))
 const restricted=await chat('BS-001')
 assert.equal(restricted.question,undefined)
 assert.equal(restricted.task.control,false)
 const current={task:'BS-001',version:pc.task.version,run:pc.run}
 for(const action of ['send','answer','stop'])await request(action,say('Доступ с ПК',current),{error:/компьютере/})
 await request('repos',{},{error:/разрешения/})
 await request('merge',{},{error:/разрешения/})
 await request('send',say('Другая задача'),{error:/занят/})
 assert.equal((await jobs()).length,1)
 assert.equal(await desktop.evaluate(()=>testbed.answers.length),0)
 await finish('BS-001','Итог с компьютера')
 assert.equal((await chat('BS-001')).messages.at(-1).text,'Итог с компьютера')
 console.log('Телефон • отдельное согласие, область проекта, пагинация и активная задача ПК с ограниченным управлением')

 const newId=nonce()
 const first=say('Покажи список деталей',{mode:'direct'})
 const {id}=await request('send',first,{id:newId})
 assert.equal(id,'BS-035')
 await waitForRun(id)
 const launch=(await jobs()).at(-1)
 assert.equal(launch.prompt,first.text)
 assert.equal(launch.access,'read')
 assert.equal(launch.cwd,'/tmp/one')
 assert.equal(launch.computer,undefined)
 assert.equal(launch.memory,false)
 assert.ok(!launch.thread)
 await request('send',first,{id:newId,error:/уже получен/})
 await desktop.evaluate(key=>testbed.question(key),id)
 const active=await chat(id)
 assert.equal(active.task.control,true)
 assert.equal(active.task.state,'waiting')
 const {sync,...waiting}=hello.projects[0].events[0]
 assert.ok(Number.isInteger(sync)&&sync>=1)
 assert.deepEqual(waiting,{id,state:'waiting',rev:1})
 assert.equal(active.question.id,'q1')
 assert.deepEqual(active.question.fields[0].choices,['Обе','Windows'])
 const answer={task:id,run:active.run,id:active.question.id,answers:[0,'С телефона']}
 const answerId=nonce()
 await request('answer',answer,{id:answerId})
 await request('answer',answer,{id:answerId,error:/уже получен/})
 assert.deepEqual(await desktop.evaluate(()=>testbed.answers.map(a=>a.answer.answers)),[{platform:'Обе',name:'С телефона'}])
 const next=say('Второй запрос',{task:id,version:active.task.version,mode:'direct'})
 const queuedId=nonce()
 assert.deepEqual(await request('send',next,{id:queuedId}),{id,queued:true})
 await request('send',next,{id:queuedId,error:/уже получен/})
 await request('send',next,{error:/изменился/})
 const queued=await chat(id)
 assert.equal(queued.task.queue,1)
 assert.equal((await jobs()).length,2)
 await desktop.evaluate(key=>testbed.finish(key),id)
 await desktop.waitForFunction(()=>testbed.history.length===3)
 const subsequent=(await jobs()).at(-1)
 assert.equal(subsequent.thread,'thread-'+id)
 assert.equal(subsequent.access,'read')
 assert.equal(subsequent.prompt,next.text)
 const ongoing=await chat(id)
 assert.equal(ongoing.task.queue,0)
 assert.notEqual(ongoing.run,active.run)
 await request('stop',{task:id,run:active.run},{error:/изменился/})
 const stopId=nonce()
 await request('stop',{task:id,run:ongoing.run},{id:stopId})
 await request('stop',{task:id,run:ongoing.run},{id:stopId,error:/уже получен/})
 const stopped=await chat(id)
 assert.equal(stopped.task.state,'paused')
 assert.equal(await desktop.evaluate(()=>testbed.running.size),0)
 console.log('Телефон • новый чат, режим напрямую, ответ, очередь, та же сессия, остановка и однократное выполнение')

 // Restart the desktop, then check the recorded mutation with the fresh lease.
 await desktop.reload()
 await click('open')
 await click('sync')
 await collect()
 await request('send',first,{id:newId,error:/уже получен/})
 assert.equal((await jobs()).length,0)
 await click('peer:')
 const oldKey=key
 await remove()
 await grant('project',true)
 await request('tasks',{},{key:oldKey,silent:true})
 await request('send',first,{key:oldKey,silent:true})
 const local=await chat('BS-001')
 assert.equal(local.task.control,true)
 const later=say('Продолжение с телефона',{task:'BS-001',version:local.task.version})
 assert.deepEqual(await request('send',later),{id:'BS-001'})
 await waitForRun('BS-001')
 const resumed=(await jobs())[0]
 assert.equal(resumed.access,'project')
 assert.equal(resumed.thread,'thread-BS-001')
 await finish('BS-001','Ответ на продолжение')
 const readOnly=await chat(id)
 await request('send',say('Продолжить чтение',{task:id,version:readOnly.task.version}))
 await waitForRun(id)
 assert.equal((await jobs()).at(-1).access,'read')
 const run=await chat(id)
 await request('send',say('Запрос в очереди',{task:id,version:run.task.version}))
 assert.equal((await chat(id)).task.queue,1)
 await remove()
 await desktop.waitForFunction(()=>testbed.running.size===0)
 const after=(await state()).projects[0].tasks.find(t=>t.id===id)
 assert.equal(after.state,'paused')
 assert.equal(after.followups?.length||0,0)
 await request('chat',{task:id},{silent:true})
 await request('send',first,{silent:true})
 assert.equal((await jobs()).length,2)
 // Revocation is scoped to the phone. The computer's own running turn
 // and its local follow-up must survive removal of a phone's queued turn.
 await grant('project',true)
 await desktop.keyboard.press('Escape')
 for(const text of ['Запрос с компьютера','Локальное продолжение']){
  await desktop.fill('#input',text)
  await desktop.press('#input','Enter')
  await waitForRun('BS-001')
 }
 await desktop.waitForFunction(()=>JSON.parse(sessionStorage.saved).projects[0].tasks.find(t=>t.id==='BS-001')?.followups?.length===1)
 await click('open')
 await click('peer:')
 const localQueue=await chat('BS-001')
 assert.equal(localQueue.task.queue,1)
 await request('send',say('Ещё одно сообщение с телефона',{task:'BS-001',version:localQueue.task.version}))
 assert.equal((await chat('BS-001')).task.queue,2)
 await remove()
 assert.ok(await desktop.evaluate(()=>testbed.running.has('BS-001')))
 const retained=(await state()).projects[0].tasks.find(t=>t.id==='BS-001').followups
 assert.deepEqual(retained.map(q=>q.text),['Локальное продолжение'])
 await desktop.evaluate(()=>testbed.finish('BS-001'))
 await desktop.waitForFunction(()=>testbed.history.length===4)
 assert.match((await jobs()).at(-1).prompt,/Локальное продолжение/)
 await finish('BS-001','Готово')
 assert.equal((await jobs()).length,4)
 assert.equal(JSON.stringify(await state()).includes(token),false)
 assert.deepEqual(errors,[])
 console.log('Телефон • перезапуск, отзыв прав, отмена запуска и очистка очереди устройства')
}finally{await close()}
