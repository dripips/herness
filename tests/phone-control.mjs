// Exercise shipped desktop code with a paired phone, in-memory transport
// and held Codex runs. Nothing is sent outside this browser.
import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1360,height:940},locale:'ru-RU'})
page.setDefaultTimeout(5000)
const errors=[]
page.on('pageerror',err=>errors.push(String(err)))
await page.route(/^https?:/,r=>{errors.push('Unexpected request');return r.abort()})
await page.addInitScript(()=>{
 const peer={id:'a'.repeat(64),session:'f'.repeat(32),name:'iPhone',platform:'iOS',lan:true,notes:[],projects:[],
  grants:[{key:'d'.repeat(32),pid:'shop',access:'project',companion:true}]}
 const network={id:'b'.repeat(64),url:'https://relay.example.test',peers:[peer],enabled:true,outgoing:[],cursor:0,declined:[]}
 const db={pid:'shop',mode:'eco',network,projects:[{
  name:'Магазин',id:'shop',code:'SHOP',cwd:'/fixture/shop',tasks:[],memo:[],pinned:[],counter:0,previewContext:true,
  servers:[{name:'Демо',host:'example.test',protocol:'ssh',dir:'/srv/shop',port:22,user:'deploy',agents:true,sudoId:'e'.repeat(32),sudoAgents:true}]
 }]}
 const h=window.host={peer,db,sent:[],runs:[],grants:[],answers:[],unexpected:[],
  fire(type,data){h.lan.onmessage({type,from:peer.id,session:peer.session,data})},
  finish(stop=false){
   const {resolve,reject,id}=h.current
   delete h.current
   if(stop)reject(Error('Остановлено'))
   else resolve({thread:'local-'+id,text:'Выполнено',tokens:100})
  },
  question(){h.current.events.onmessage({kind:'question',key:'q',questions:[
   {id:'platform',question:'Платформа?',header:'Платформа',isOther:false,options:[{label:'iOS'},{label:'Windows'}]}
  ]})}
 }
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return sessionStorage.saved?JSON.parse(sessionStorage.saved):db
   case 'save_state':sessionStorage.saved=JSON.stringify(d.data);return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36},models:['gpt-6.2-sol','gpt-6-luna']}
   case 'graph_refresh':return {ready:true,hits:[]}
   case 'memory_find':return {hits:[],total:0,count:0,next:null,graph:{ready:true,hits:[]}}
   case 'estimate_tokens':return Math.ceil(d.text.length/3)
   case 'agent_history':return {items:[{task:d.task,model:'fixture',role:'work',files:2,count:3,inspection:{command:'NOT_SHARED'}},{task:'other',model:'NOT_SHARED'}]}
   case 'list_skills':return []
   case 'git_info':return null
   case 'access_grant':h.grants.push(d.enable);return d.enable
   case 'desktop_notify':
   case 'watch_link':return
   case 'lan_link':h.lan=d.events;return {enabled:true}
   case 'device_link':{
    const r=d.req
    if(r.op==='info')return {id:network.id,url:network.url,configured:true}
    if(r.op==='poll')return {cursor:r.after,messages:[]}
    if(r.op==='send'){h.sent.push(r.data);return {}}
    throw Error('unexpected '+r.op)
   }
   case 'launch':{
    if(h.current)throw Error('Concurrent launches in one project')
    const t=JSON.parse(sessionStorage.saved).projects[0].tasks.find(t=>t.id===d.id)
    h.runs.push({id:d.id,runId:d.runId,req:d.req,phone:d.phone,marker:t.phoneRun,access:t.access})
    d.events.onmessage({kind:'thread',thread:'local-'+d.id})
    return new Promise((resolve,reject)=>{h.current={...d,resolve,reject}})
   }
   case 'answer_question':
   case 'stop':
    if(!h.current||d.runId!==h.current.runId||d.id!==h.current.id)throw Error('Wrong run')
    if(cmd==='stop')return h.finish(true)
    h.answers.push(d.answer)
    h.current.events.onmessage({kind:'resolved',key:d.answer.key})
    return
   default:h.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})
const click=cmd=>page.locator('[data-do^="'+cmd+'"]:visible').first().click()
const saved=()=>page.evaluate(()=>JSON.parse(sessionStorage.saved))
const hello=()=>page.evaluate(()=>host.sent.findLast(m=>m.type==='hello').projects[0])
const run=async n=>{
 await page.waitForFunction(n=>host.runs.length===n,n)
 return page.evaluate(()=>host.runs.at(-1))
}
let seq=0
async function ask(action,params={},repeat=false){
 const request=(repeat?seq:++seq).toString(16).padStart(32,'0')
 const at=await page.evaluate(({action,params,request})=>{
  const msg=host.sent.findLast(m=>m.type==='hello')
  const count=host.sent.length
  host.fire('message',{type:'desk',v:1,at:Date.now(),session:host.peer.session,key:msg.projects[0].key,lease:msg.lease,request,action,params})
  return count
 },{action,params,request})
 await page.waitForFunction(({request,at})=>host.sent.slice(at).some(m=>m.request===request),{request,at})
 return page.evaluate(request=>host.sent.findLast(m=>m.request===request),request)
}
async function allowFull(enable){
 await click('link-scope')
 const field=page.locator('.scope-row [name=fullAccess]')
 const terminal=page.locator('.scope-row [name=terminal]')
 const ssh=page.locator('.scope-row [name=sshTerminal]')
 const servers=page.locator('.scope-row [name=servers]')
 assert.equal(await field.isChecked(),!enable)
 if(enable){
  assert.ok(await ssh.isDisabled())
  await servers.check()
  await ssh.check()
  await servers.uncheck()
  assert.ok(await ssh.isDisabled())
  assert.equal(await ssh.isChecked(),false)
  await servers.check()
  await ssh.check()
  await terminal.check()
  await field.check()
  await page.selectOption('#scope-access-0','read')
  for(const opt of [field,terminal,ssh]){
   assert.ok(await opt.isDisabled())
   assert.equal(await opt.isChecked(),false)
  }
  await page.selectOption('#scope-access-0','project')
  assert.equal(await field.isChecked(),false)
 }
 for(const opt of [terminal,ssh]){
  assert.equal(await opt.isChecked(),!enable)
  await opt.setChecked(enable)
 }
 await field.setChecked(enable)
 await click('link-save-scope')
 await page.waitForFunction(enable=>host.sent.findLast(m=>m.type==='hello').projects[0].fullAccess===enable,enable)
 await page.evaluate(()=>host.fire('up'))
 const grant=(await saved()).network.peers[0].grants[0]
 for(const field of ['fullAccess','terminal','sshTerminal']){
  assert.equal(grant[field],enable)
  assert.equal((await hello())[field],enable)
 }
}
try{
 await page.goto(pathToFileURL(resolve(process.env.HERNESS_TEST_DIST||'dist','index.html')).href)
 await page.waitForFunction(()=>host.lan&&host.sent.length)
 await page.evaluate(()=>host.fire('up'))
 const initial=await hello()
 assert.ok(initial.accessModes)
 for(const field of ['fullAccess','terminal','sshTerminal'])assert.equal(initial[field],false)
 await click('access')
 await click('permit:full')
 await page.fill('#input','Проверь каталог')
 await page.press('#input','Enter')
 await click('ctx-send')
 const desktop=await run(1)
 assert.equal(desktop.req.access,'full')
 assert.equal(desktop.phone,undefined)
 assert.deepEqual(desktop.req.sshSudo,['e'.repeat(32)])
 const task=desktop.id
 const chat=async()=> (await ask('chat',{task})).data
 const send=async params=>ask('send',{text:'Продолжай',mode:'eco',task,version:(await chat()).task.version,...params})
 const full={access:'full',confirmFull:true}
 await page.evaluate(()=>host.question())
 const limited=await chat()
 assert.equal(limited.task.access,'full')
 assert.ok(!limited.task.control&&limited.task.canSend&&!limited.question)
 assert.equal(limited.settings.limits[0].left,64)
 assert.equal(limited.settings.models.length,2)
 const info=(await ask('taskInfo',{task})).data
 assert.equal(info.runs.length,1)
 assert.equal(info.runs[0].files,2)
 assert.doesNotMatch(JSON.stringify(info),/NOT_SHARED/)
 const answer={task,run:limited.run,id:'q',answers:[1]}
 for(const action of ['answer','stop'])assert.ok((await ask(action,answer)).error)
 assert.ok((await send(full)).error)
 assert.ok((await send({access:'invalid'})).error)
 assert.ok((await send({mode:'direct',choice:{id:'unknown',effort:'low'},access:'read'})).error)
 const read={access:'read',mode:'direct',choice:{id:'gpt-6-luna',effort:'high'},text:'Проверь только чтением'}
 assert.deepEqual((await send(read)).data,{id:task,queued:true})
 assert.equal((await chat()).task.queue,1)
 assert.equal((await chat()).run,desktop.runId)
 await click('link-open')
 await click('link-peer:')
 await allowFull(true)
 assert.equal((await hello()).key,initial.key)
 const authorized=await chat()
 assert.ok(authorized.task.control&&authorized.question)
 assert.equal(authorized.run,desktop.runId)
 assert.ok((await ask('answer',answer)).data.ok)
 assert.deepEqual(await page.evaluate(()=>host.answers[0].answers),{platform:'Windows'})
 assert.ok((await send({access:'full'})).error)
 assert.ok((await send({...full,confirmFull:'yes'})).error)
 const next=await send(full)
 assert.deepEqual(next.data,{id:task,queued:true})
 assert.ok((await ask('send',full,true)).error)
 const other=(await ask('send',{access:'project',mode:'auto',text:'Отдельная задача'})).data
 assert.ok(other.queued&&other.id!==task)
 assert.equal((await chat()).task.queue,2)
 assert.equal(await page.evaluate(()=>host.runs.length),1)
 await page.evaluate(()=>host.finish())
 const second=await run(2)
 assert.equal(second.req.access,'read')
 assert.equal(second.req.prompt,read.text)
 assert.equal(second.req.model,read.choice.id)
 assert.equal(second.req.effort,read.choice.effort)
 assert.equal(second.access,'project')
 assert.equal(second.marker,undefined)
 assert.equal((await chat()).task.access,'read')
 await page.evaluate(()=>host.finish())
 const third=await run(3)
 assert.equal(third.req.access,'full')
 assert.equal(third.access,'project')
 assert.equal(third.req.sshSudo,undefined)
 assert.doesNotMatch(third.req.prompt,/example\.test/)
 assert.deepEqual(third.phone,{peer:'a'.repeat(64),session:'f'.repeat(32),key:initial.key,request:next.request,...full})
 assert.deepEqual(third.marker,third.phone)
 assert.ok((await ask('stop',{task,run:desktop.runId})).error)
 await page.evaluate(()=>host.finish())
 const fourth=await run(4)
 assert.equal(fourth.id,other.id)
 assert.equal(fourth.req.access,'project')
 assert.equal((await chat()).task.access,'project')
 assert.equal((await saved()).projects[0].tasks.find(t=>t.id===task).phoneRun,undefined)
 assert.ok((await ask('stop',{task:other.id,run:fourth.runId})).data.ok)
 await page.waitForFunction(()=>!host.current)
 const active=await send(full)
 assert.equal(active.data.id,task)
 const fifth=await run(5)
 assert.equal(fifth.req.access,'full')
 assert.equal(fifth.phone.request,active.request)
 assert.ok((await send(full)).data.queued)
 await allowFull(false)
 await page.waitForFunction(()=>!host.current)
 const final=(await saved()).projects[0]
 const stopped=final.tasks.find(t=>t.id===task)
 assert.equal(stopped.state,'paused')
 assert.equal(stopped.phoneRun,undefined)
 assert.equal(stopped.followups?.length||0,0)
 assert.equal(stopped.access,'project')
 assert.ok(final.previewContext)
 assert.ok((await send(full)).error)
 assert.deepEqual(await page.evaluate(()=>host.grants),[true,false])
 assert.equal(await page.evaluate(()=>host.runs.length),5)
 assert.deepEqual(await page.evaluate(()=>host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Phone access opt-in, live desktop control, FIFO, one-shot full access, model and revocation passed.')
}catch(e){
 console.error(errors,await page.evaluate(()=>[host.unexpected,document.querySelector('#link-error')?.textContent,host.sent.at(-1)?.error,host.runs.length]))
 throw e
}finally{await browser.close()}
