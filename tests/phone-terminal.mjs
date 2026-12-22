// Exercise the bundled desktop with a paired iPhone over the LAN test
// transport. No local processes, servers or real credentials are involved.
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
 const grants=Array.from({length:4},(_,i)=>({
  key:String(i+1).repeat(32),pid:'p'+i,access:i===2?'read':'project',
  companion:true,terminal:i!==3,servers:i!==3,sshTerminal:true
 }))
 const peer={id:'a'.repeat(64),session:'f'.repeat(32),name:'iPhone',platform:'iOS',lan:true,notes:[],projects:[],grants}
 const network={id:'b'.repeat(64),url:'https://relay.example.test',peers:[peer],enabled:true,outgoing:[],cursor:0,declined:[]}
 const db={pid:'p0',mode:'auto',network,projects:grants.map(({pid},i)=>({
  id:pid,code:'BOX'+i,name:'Folder '+i,cwd:'/fixture/'+i,tasks:[],memo:[],pinned:[],counter:0,
  servers:[
   {name:'Demo',protocol:'ssh',host:'demo.example.test',user:'fixture',port:22,dir:'/srv',phone:true,
    sudoId:'e'.repeat(32),sudoAgents:true,sudoTerminal:true,agents:true},
   {name:'Transfer',protocol:'sftp',host:'files.example.test',user:'fixture',port:22,dir:'/',phone:true},
   {name:'Private',protocol:'ssh',host:'private.example.test',user:'fixture',port:22,dir:'/',phone:false}
  ]
 }))}
 const h=window.host={peer,db,sent:[],pty:[],commands:[],stops:[],remote:[],unexpected:[],saves:[],
  fire(type,data){h.lan.onmessage({type,from:peer.id,session:peer.session,data})},
  finish(code,output,reason=null){h.local.resolve({code,output,reason,duration:12});delete h.local}
 }
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return db
   case 'save_state':h.saves.push(JSON.stringify(d.data));return
   case 'inspect':return {auth:'chatgpt',models:['model']}
   case 'graph_refresh':return {ready:true,hits:[]}
   case 'memory_find':return {hits:[],total:0,count:0,next:null,graph:{ready:true,hits:[]}}
   case 'list_skills':return []
   case 'git_info':return null
   case 'watch_link':return
   case 'lan_link':h.lan=d.events;return {enabled:true}
   case 'device_link':{
    const r=d.req
    if(r.op==='info')return {id:network.id,url:network.url,configured:true}
    if(r.op==='poll')return {cursor:r.after,messages:[]}
    if(r.op==='send'){h.sent.push(r.data);return {}}
    throw Error('unexpected '+r.op)
   }
   case 'pty_open':
    h.pty.push({cmd,...d})
    return {id:crypto.randomUUID().replaceAll('-','')}
   case 'pty_read':
    h.pty.push({cmd,...d})
    return {text:'\x1b[32mТест\r\n',next:15,done:false,more:false,exit:null,dropped:false}
   case 'pty_write':
   case 'pty_stop':
   case 'pty_resize':
    h.pty.push({cmd,...d})
    return
   case 'workbench_run':{
    const {events,...input}=d
    h.commands.push(input)
    return new Promise(resolve=>{h.local={events,resolve,id:input.id}})
   }
   case 'workbench_stop':
    h.stops.push(d.id)
    if(d.id===h.local?.id)h.finish(null,'','stopped')
    return
   case 'server_io':
    h.remote.push(structuredClone(d))
    return {text:'SSH_RESULT'}
   default:h.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})
let seq=0
async function ask(action,params={},index=0,repeat=false){
 const request=(repeat?seq:++seq).toString(16).padStart(32,'0')
 const at=await page.evaluate(({action,params,index,request})=>{
  const msg=host.sent.findLast(m=>m.type==='hello')
  const count=host.sent.length
  host.fire('message',{type:'desk',v:1,at:Date.now(),session:host.peer.session,key:msg.projects[index].key,lease:msg.lease,request,action,params})
  return count
 },{action,params,index,request})
 await page.waitForFunction(({request,at})=>host.sent.slice(at).some(m=>m.request===request),{request,at})
 return page.evaluate(request=>host.sent.findLast(m=>m.request===request),request)
}
const command={command:'LOCAL_FIXTURE',confirmed:true}
const read=(id,offset=0,index=0)=>ask('termRead',{id,offset},index)
const started=async params=>{
 const result=await ask('termStart',params)
 assert.equal(result.error,undefined)
 assert.ok(result.data.id)
 return result.data.id
}
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await page.waitForFunction(()=>host.lan&&host.sent.some(m=>m.type==='hello'))
 await page.evaluate(()=>host.fire('up'))
 const grants=await page.evaluate(()=>host.sent.findLast(m=>m.type==='hello').projects)
 assert(grants[0].terminal&&grants[0].sshTerminal&&grants[0].pty)
 assert(!grants[2].pty&&!grants[3].pty)
 assert(!grants[2].terminal&&!grants[2].sshTerminal)
 assert(!grants[3].terminal&&!grants[3].sshTerminal)
 for(const i of [2,3])assert.ok((await ask('termStart',command,i)).error)
 for(const invalid of [{confirmed:false},{command:''},{command:' '},{command:'a\0b'},{server:'missing'}]){
  assert.ok((await ask('termStart',{...command,...invalid})).error)
 }
 assert.deepEqual(await page.evaluate(()=>[host.commands.length,host.remote.length]),[0,0])

 const id=await started(command)
 await ask('termStart',command,0,true)
 const local=await page.evaluate(()=>host.commands)
 assert.equal(local.length,1)
 assert.equal(local[0].command,command.command)
 assert.equal(local[0].cwd,'/fixture/0')
 assert.equal(local[0].path,'')
 assert.ok((await read(id,0,1)).error)
 assert.ok((await ask('termStop',{id},1)).error)
 assert.deepEqual(await page.evaluate(()=>host.stops),[])
 await page.evaluate(()=>host.local.events.onmessage('Строка 1\n'))
 const a=(await read(id)).data
 assert.equal(a.text,'Строка 1\n')
 assert.equal(a.done,false)
 await page.evaluate(()=>host.finish(7,'Строка 1\nСтрока 2'))
 const b=(await read(id,a.next)).data
 assert.equal(b.text,'Строка 2')
 assert.equal(b.done,true)
 assert.equal(b.exit,7)
 const active=await started(command)
 assert.ok((await ask('termStop',{id:active})).data.ok)
 assert.equal((await read(active)).data.done,true)
 assert.ok(await page.evaluate(()=>host.stops[0]===host.commands[1].id))

 const {servers}=(await ask('wsServers')).data
 assert.deepEqual(servers.map(s=>s.name),['Demo','Transfer'])
 assert(!JSON.stringify(servers).includes('sudo'))
 assert(servers[0].terminal&&!servers[1].terminal)
 const size={cols:80,rows:24,confirmed:true}
 for(const i of [2,3])assert.ok((await ask('ptyOpen',size,i)).error)
 for(const q of [{...size,confirmed:false},{...size,cols:0},{...size,server:servers[1].id},{...size,server:'f'.repeat(32)}])
  assert.ok((await ask('ptyOpen',q)).error)
 const pty=(await ask('ptyOpen',size)).data.id
 assert.ok((await ask('ptyOpen',size,0,true)).error)
 const input={id:pty,seq:0,text:'PTY_FIXTURE\r'}
 assert.ok((await ask('ptyWrite',input,1)).error)
 assert.ok((await ask('ptyWrite',{...input,seq:2})).error)
 assert.deepEqual((await ask('ptyWrite',input)).data,{ok:true,next:1})
 assert.ok((await ask('ptyWrite',input)).error)
 assert.ok((await ask('ptyWrite',{...input,seq:1,text:'Ю'.repeat(4097)})).error)
 assert.equal((await ask('ptyWrite',{id:pty,seq:1,text:' \t\x03'})).data.next,2)
 assert.equal((await ask('ptyResize',{id:pty,cols:110,rows:16})).data.ok,true)
 assert.ok((await ask('ptyRead',{id:pty,offset:0},1)).error)
 assert.equal((await ask('ptyRead',{id:pty,offset:0})).data.text,'\x1b[32mТест\r\n')
 assert.ok((await ask('ptyStop',{id:pty},1)).error)
 assert.equal((await ask('ptyStop',{id:pty})).data.ok,true)
 assert.ok((await ask('ptyRead',{id:pty,offset:0})).error)
 const shell=(await ask('ptyOpen',{...size,server:servers[0].id})).data.id
 const ops=await page.evaluate(()=>host.pty)
 assert.deepEqual(ops.map(o=>o.cmd),['pty_open','pty_write','pty_write','pty_resize','pty_read','pty_stop','pty_open'])
 assert.equal(ops[0].profile,null)
 assert.equal(ops[0].cwd,'/fixture/0')
 assert.equal(ops[2].text,' \t\x03')
 assert.deepEqual(ops.at(-1).profile,{name:'Demo',protocol:'ssh',host:'demo.example.test',user:'fixture',port:22,dir:'/srv'})
 assert(ops.every(o=>o.grant.key===grants[0].key&&o.grant.session==='f'.repeat(32)&&o.grant.peer==='a'.repeat(64)))
 const remote={command:'REMOTE_FIXTURE',server:servers[0].id,confirmed:true}
 assert.ok((await ask('termStart',{...remote,server:servers[1].id})).error)
 assert.ok((await ask('termStart',remote,1)).error)
 assert.ok((await ask('termStart',{...remote,confirmed:false})).error)
 const remoteId=await started(remote)
 await ask('termStart',remote,0,true)
 const result=(await read(remoteId)).data
 assert.equal(result.text,'SSH_RESULT')
 assert.equal(result.done,true)
 const calls=await page.evaluate(()=>host.remote)
 assert.equal(calls.length,1)
 assert.equal(calls[0].cwd,'/fixture/0')
 assert.equal(calls[0].profile.host,'demo.example.test')
 assert.deepEqual(calls[0].action,{op:'exec',text:remote.command})
 for(const key of ['sudoId','sudoTerminal','sudoAgents'])assert(!Object.hasOwn(calls[0].profile,key))
 await page.evaluate(()=>{
  const profiles=host.db.projects[0].servers
  profiles[0]={...profiles[0],host:'new.example.test'}
 })
 assert.ok((await ask('termStart',remote)).error)
 assert.ok((await read(remoteId)).error)
 assert.ok((await ask('ptyRead',{id:shell,offset:0})).error)
 assert.equal(await page.evaluate(()=>host.pty.at(-1).cmd),'pty_stop')
 assert.equal(await page.evaluate(()=>host.remote.length),1)
 assert.equal(await page.evaluate(()=>host.saves.some(s=>/LOCAL_FIXTURE|REMOTE_FIXTURE|SSH_RESULT|PTY_FIXTURE|Строка 1/.test(s))),false)
 assert.deepEqual(await page.evaluate(()=>host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Phone terminals: grant isolation, confirmations, live output, stop, SSH, profile changes and replay passed')
}catch(e){
 console.error(errors,await page.evaluate(()=>[host.unexpected,host.sent.at(-1)?.error,host.commands.length,host.remote.length]))
 throw e
}finally{await browser.close()}
