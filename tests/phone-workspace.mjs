// Isolate the desktop webview, document permissions and the native boundary.
// Encrypted Dart / Rust sockets are exercised separately in lan-relay.mjs.
import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1280,height:940},locale:'ru-RU'})
page.setDefaultTimeout(4500)
const errors=[]
page.on('pageerror',err=>errors.push(String(err)))
await page.route(/^https?:/,r=>{errors.push(r.request().url());return r.abort()})
await page.addInitScript(()=>{
 // Invalid synthetic marker exercises the existing text filter. Only record
 // whether it matched in memory, never retain the config body in fixtures.
 const config=()=> 'APP_LABEL=sk-'+'_'.repeat(12)+'\n'
 const peer={id:'a'.repeat(64),session:'f'.repeat(32),name:'iPhone',platform:'iOS',notes:[],projects:[],
  grants:[{key:'d'.repeat(32),pid:'p0',access:'project',companion:true,forge:true}]}
 const network={id:'b'.repeat(64),url:'https://relay.example.test',peers:[peer],enabled:true,outgoing:[],cursor:0,declined:[]}
 const db={pid:'p0',mode:'auto',network,projects:['Магазин','Склад','Витрина'].map((name,i)=>({
  name,id:'p'+i,code:'BOX'+i,cwd:'/fixture/'+i,tasks:[],memo:[],pinned:[],counter:0,
  servers:[{name:'Демо',host:'example.test',protocol:'ssh',dir:'/srv/shop',port:22,user:'fixtureuser',agents:false},
   {name:'Restricted',host:'admin.example.test',protocol:'ssh',dir:'/srv/shop',port:22,user:'root',agents:true},
   {name:'Restricted SFTP',host:'admin.example.test',protocol:'sftp',dir:'/srv/shop',port:22,user:'ROOT',agents:false}]
 }))}
 const h=window.host={peer,db,sent:[],calls:[],unexpected:[],lan:[],saves:[],fire(type,data){
  h.lan.at(-1).events.onmessage({type,from:peer.id,session:peer.session,data})
 }}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return db
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36},models:['gpt-6.2-sol']}
   case 'graph_refresh':return {ready:true,hits:[]}
   case 'memory_find':return {hits:[],total:0,count:0,next:null,graph:{ready:true,hits:[]}}
   case 'list_skills':return []
   case 'save_state':h.saves.push(d.data);return
   case 'watch_link':return
   case 'lan_link':h.lan.push(d);return {enabled:!!d.peers.length}
   case 'device_link':{
    const r=d.req
    if(r.op==='info')return {id:network.id,url:network.url,configured:true}
    if(r.op==='poll'){
     if(h.offline)throw Error('Relay offline')
     if(h.fromRelay){const msg=h.fromRelay;h.fromRelay=null;return {cursor:r.after+1,messages:[{seq:r.after+1,from:peer.id,data:msg}]}}
     return {cursor:r.after,messages:[]}
    }
    if(r.op==='send'){
     const msg=r.data
     if(msg.data?.text===config()){
      const {text,...data}=msg.data
      h.sent.push({...msg,data:{...data,matches:true}})
     }else h.sent.push(msg)
     return {}
    }
    throw Error('unexpected '+r.op)
   }
   case 'server_io':
   case 'workbench_files':{
    const a=d.action
    if(a.op==='save'&&a.path.endsWith('.env')){
     const {text,...action}=a
     h.calls.push({cmd,...d,action:{...action,matches:text===config()}})
    }else h.calls.push({cmd,...d})
    const hidden=['.env','.editorconfig','.git','.ssh','id_ed25519','local.keystore','file.pem']
    if(a.op==='list')return cmd==='server_io'?{names:['remote.md',...hidden],dirs:[]}:
     {files:[...hidden.map(name=>({name,dir:false})),{name:'docs',dir:true},{name:'README.md',dir:false}]}
    if(a.op==='read'&&a.path==='.config/binary')return {text:'bad\0',version:'1'.repeat(64)}
    if(a.op==='read'&&a.path==='.config/key')return {text:'-----BEGIN '+'PRIVATE KEY-----',version:'1'.repeat(64)}
    if(a.op==='read'&&(a.path.endsWith('.env')||a.path==='ordinary.txt')){
     if(h.delayRead)await new Promise(resolve=>{h.release=resolve})
     return {text:config(),version:'1'.repeat(64),writable:true,eol:'LF'}
    }
    if(a.op==='read')return {text:a.path==='huge'?'ю'.repeat(30000):cmd==='server_io'?'one\r\ntwo':'текст',version:'1'.repeat(64),writable:true,eol:'LF'}
    if(a.op==='save'){
     if(h.conflict)throw Error('Файл изменился на диске.')
     return {version:'2'.repeat(64)}
    }
    throw Error('unexpected '+a.op)
   }
   default:h.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})
const click=cmd=>page.locator('[data-do^="link-'+cmd+'"]:visible').first().click()
const hello=()=>page.evaluate(()=>host.sent.findLast(m=>m.type==='hello'))
let seq=0
async function ask(action,params={},index=0,repeat=false,relay=false){
 const request=(repeat?seq:++seq).toString(16).padStart(32,'0')
 const at=await page.evaluate(({action,params,index,request,relay})=>{
  const msg=host.sent.findLast(m=>m.type==='hello')
  const count=host.sent.length
  if(params.text==='[config]')params.text='APP_LABEL=sk-'+'_'.repeat(12)+'\n'
  const data={type:'desk',v:1,at:Date.now(),session:host.peer.session,key:msg.projects[index].key,lease:msg.lease,request,action,params}
  if(relay)host.fromRelay=data
  else host.fire('message',data)
  return count
 },{action,params,index,request,relay})
 if(relay)await click('sync')
 await page.waitForFunction(({request,at})=>host.sent.slice(at).some(m=>m.request===request),{request,at})
 return page.evaluate(request=>host.sent.findLast(m=>m.request===request),request)
}
try{
 await page.goto(pathToFileURL(resolve(process.env.HERNESS_TEST_DIST||'dist','index.html')).href)
 await page.waitForFunction(()=>host.sent.length)
 const first=await hello()
 assert.equal(first.totalProjects,3)
 assert.equal(first.projects.length,1)
 assert.equal(first.projects[0].fullFiles,undefined)
 assert.equal(first.projects[0].pty,undefined)
 assert.equal(await page.evaluate(()=>host.lan.length),0)
 await click('open');await click('peer:');await click('scope')
 assert.equal(await page.textContent('#scope-count'),'Выбрано 1 из 3')
 await click('all')
 assert.equal(await page.textContent('#scope-count'),'Выбрано 3 из 3')
 await page.check('#link-lan')
 const row=page.locator('.scope-row[data-folder="p0"]')
 const hidden=row.locator('[name=fullFiles]')
 assert.ok(await hidden.isDisabled())
 for(const field of ['workspace','servers'])await page.check('.scope-row[data-folder="p0"] [name='+field+']')
 await page.check('.scope-row[data-folder="p1"] [name=workspace]')
 assert.ok(await hidden.isEnabled())
 assert.ok(await page.locator('.scope-row[data-folder="p1"] [name=fullFiles]').isDisabled())
 assert.equal(await hidden.isChecked(),false)
 assert.equal(await page.inputValue('#scope-access-1'),'read')
 assert.equal(await page.inputValue('#scope-access-0'),'project')
 if(process.env.WORKBENCH_SHOTS)await page.locator('dialog[open]').screenshot({path:'validation/0.7.3/phone-access.png'})
 await click('save-scope')
 await page.waitForFunction(()=>host.lan.length&&host.sent.at(-1).projects?.length===3)
 assert.deepEqual(await page.evaluate(()=>host.lan[0].peers),[{id:'a'.repeat(64),session:'f'.repeat(32)}])
 const project=(await hello()).projects[0]
 assert.ok(project.workspace&&project.servers&&project.forge&&project.key===first.projects[0].key)
 assert.equal(project.fullFiles,undefined)
 await page.evaluate(()=>{
  host.offline=true
  host.fire('up')
  host.fire('message',{session:host.peer.session,type:'hello',v:1,at:Date.now(),lease:'4'.repeat(32),platform:'iOS',name:'iPhone',version:'0.7.3',projects:[]})
 })
 await click('sync')
 assert.match(await page.textContent('#link-panel'),/Локальная сеть/)
 assert.ok((await ask('tasks')).data)
 assert.deepEqual((await ask('wsList',{path:''})).data.entries.map(x=>x.name),['docs','README.md'])
 assert.ok((await ask('wsList',{path:''},2)).error)
 assert.ok((await ask('wsServers',{},1)).error)
 const path='README.md',version='1'.repeat(64),edit={path,version,text:'два\n'}
 for(const invalid of ['../else','src/../file','.env','/etc','id_rsa','src\\.env'])assert.ok((await ask('wsRead',{path:invalid})).error)
 assert.ok((await ask('wsRead',{path:'.env',fullFiles:true})).error)
 assert.equal(await page.evaluate(()=>host.calls.length),1)
 assert.equal((await ask('wsRead',{path},1)).data.writable,false)
 assert.ok((await ask('wsSave',edit,1)).error)
 assert.ok((await ask('wsRead',{path:'huge'})).error)
 assert.ok((await ask('wsSave',edit)).error)
 assert.equal((await ask('wsRead',{path})).data.text,'текст')
 await page.evaluate(()=>host.conflict=true)
 assert.match((await ask('wsSave',edit)).error,/изменился/)
 await page.evaluate(()=>host.conflict=false)
 assert.equal((await ask('wsSave',edit)).data.version,'2'.repeat(64))
 assert.ok((await ask('wsSave',edit,0,true)).error)
 assert.equal(await page.evaluate(()=>host.calls.filter(x=>x.action.op==='save').length),2)
 const profiles=(await ask('wsServers')).data
 assert.equal(JSON.stringify(profiles).includes('fixtureuser'),false)
 assert.deepEqual(profiles.servers.map(x=>x.name),['Демо'])
 const server=profiles.servers[0].id
 assert.ok((await ask('wsList',{path:'',server})).data)
 assert.equal((await ask('wsRead',{path:'remote.md',server})).data.eol,'CRLF')
 const remote={...edit,server,path:'remote.md'}
 assert.ok((await ask('wsSave',remote)).error)
 await page.evaluate(()=>{host.offline=false;host.fire('down')})
 assert.ok((await ask('wsSave',{...remote,confirmed:true},0,false,true)).data)
 const last=await page.evaluate(()=>host.calls.at(-1))
 assert.deepEqual(last.action,{op:'save',path:'/srv/shop/remote.md',version,text:'два\r\n'})
 assert.equal(last.cwd,'/fixture/0')
 // A known phone handle must not grant access after a privilege change.
 await page.evaluate(()=>{host.db.projects[0].servers[0].user='root'})
 const count=await page.evaluate(()=>host.calls.length)
 assert.ok((await ask('wsRead',{server,path:'remote.md'},0,false,true)).error)
 assert.deepEqual((await ask('wsServers',{},0,false,true)).data.servers,[])
 await page.evaluate(()=>{host.db.projects[0].servers[0].phone=true})
 const privileged=(await ask('wsServers',{},0,false,true)).data.servers
 assert.equal(privileged.length,1)
 assert.equal(privileged[0].root,true)
 assert.notEqual(privileged[0].id,server)
 await page.evaluate(()=>{host.db.projects[0].servers[0].phone=false})
 assert.deepEqual((await ask('wsServers',{},0,false,true)).data.servers,[])
 assert.equal(await page.evaluate(()=>host.calls.length),count)

 // Full access is an explicit choice on one row. Closing the confirmation
 // and editing checkboxes alone must not alter any live grant.
 await page.evaluate(()=>{
  const s=host.db.projects[0].servers[0]
  s.user='fixtureuser';delete s.phone
  host.fire('up')
 })
 await click('scope')
 await hidden.check()
 await row.locator('[name=servers]').uncheck()
 assert.ok(await hidden.isChecked())
 await row.locator('[name=workspace]').uncheck()
 assert.ok(await hidden.isDisabled())
 assert.equal(await hidden.isChecked(),false)
 const all=row.locator('[data-scope=full]')
 await all.click()
 assert.match(await page.innerText('#scope-confirm'),/Магазин/)
 assert.match(await page.innerText('#scope-confirm'),/iPhone/)
 await page.keyboard.press('Escape')
 await page.locator('#scope-settings').waitFor()
 assert.equal(await hidden.isChecked(),false)
 await page.setViewportSize({width:350,height:680})
 assert.ok(await page.locator('#modal').evaluate(e=>e.scrollWidth<=e.clientWidth+1))
 await all.click()
 assert.ok(await page.locator('#modal').evaluate(e=>e.scrollWidth<=e.clientWidth+1))
 await page.click('[data-scope=confirm]')
 assert.equal(await row.locator('input:not(:checked)').count(),0)
 assert.equal(await page.inputValue('#scope-access-1'),'read')
 assert.equal((await hello()).projects[0].fullFiles,undefined)
 await page.setViewportSize({width:1280,height:940})
 await click('save-scope')
 await page.waitForFunction(()=>host.sent.findLast(m=>m.type==='hello').projects[0].fullFiles)
 const granted=(await hello()).projects[0]
 assert.equal(granted.key,project.key)
 for(const field of ['workspace','servers','forge','fullAccess','terminal','sshTerminal','fullFiles','pty'])assert.equal(granted[field],true)
 assert.equal((await hello()).projects[1].fullFiles,undefined)
 assert.deepEqual((await ask('wsList',{path:''})).data.entries.map(x=>x.name).sort(),['.editorconfig','.env','README.md','docs'])
 const beforeInvalid=await page.evaluate(()=>host.calls.length)
 for(const path of ['.','..','./.env','../.env','x/../.env','/etc/passwd','x\\y','.git/config','.GIT/hooks/pre-commit',
  '.ssh/config','.gnupg/options','a.p12','client.key','local.keystore','id_rsa','id_ed25519','a.pem','a:stream','a//.env'])
  assert.ok((await ask('wsRead',{path})).error)
 assert.equal(await page.evaluate(()=>host.calls.length),beforeInvalid)
 for(const path of ['ordinary.txt','.config/binary','.config/key'])assert.ok((await ask('wsRead',{path})).error)
 assert.equal((await ask('wsRead',{path:'.config/settings.json'})).data.sensitive,true)
 const configEdit={path:'.env',version,text:'[config]'}
 assert.ok((await ask('wsSave',configEdit)).error)
 const env=(await ask('wsRead',{path:'.env'})).data
 assert.ok(env.sensitive&&env.writable&&env.matches)
 assert.equal((await ask('wsSave',configEdit)).data.version,'2'.repeat(64))
 assert.ok(await page.evaluate(()=>host.calls.at(-1).action.matches))
 assert.ok((await ask('wsRead',{path:'.env'},1)).error)
 const ssh=(await ask('wsServers')).data.servers[0].id
 const names=(await ask('wsList',{path:'',server:ssh})).data.entries.map(e=>e.name)
 assert.ok(names.includes('.env')&&!names.includes('.git'))
 assert.ok((await ask('wsRead',{path:'.env',server:ssh})).data.sensitive)
 assert.ok((await ask('wsSave',{...configEdit,server:ssh})).error)
 assert.ok((await ask('wsSave',{...configEdit,server:ssh,confirmed:true})).data)
 assert.ok(await page.evaluate(()=>host.calls.at(-1).action.matches&&host.calls.at(-1).phone===true))
 await page.evaluate(()=>host.db.projects[0].servers.push(
  {name:'FTP',host:'files.example.test',port:21,user:'',protocol:'ftp',dir:'/files'},
  {name:'FTPS',host:'files.example.test',port:21,user:'',protocol:'ftps',dir:'/files'}
 ))
 for(const item of (await ask('wsServers')).data.servers.filter(s=>s.protocol.startsWith('ftp'))){
  assert.ok(!(await ask('wsList',{path:'',server:item.id})).data.entries.some(e=>e.name==='.env'))
  assert.ok((await ask('wsRead',{path:'.env',server:item.id})).error)
 }
 assert.ok(await page.evaluate(()=>host.saves.every(s=>!JSON.stringify(s).includes('APP_LABEL='))))
 // Full file editing is independent of terminal and Codex permissions.
 await click('scope')
 for(const field of ['terminal','sshTerminal','fullAccess'])await row.locator('[name='+field+']').uncheck()
 await click('save-scope')
 await page.waitForFunction(()=>!host.sent.findLast(m=>m.type==='hello').projects[0].fullAccess)
 assert.equal((await hello()).projects[0].pty,undefined)
 assert.equal((await hello()).projects[0].fullFiles,true)
 assert.ok((await ask('wsRead',{path:'.env'})).data.matches)

 // Revoke while an old read is outstanding. Neither the old result nor an
 // existing write version or server handle can be used after the change.
 await page.evaluate(()=>{
  host.delayRead=true
  const msg=host.sent.findLast(m=>m.type==='hello')
  host.fire('message',{type:'desk',v:1,at:Date.now(),session:host.peer.session,key:msg.projects[0].key,lease:msg.lease,
   request:'f'.repeat(32),action:'wsRead',params:{path:'.env'}})
 })
 await page.waitForFunction(()=>host.release)
 const beforeRevocation=await page.evaluate(()=>{
  const msg=host.sent.findLast(m=>m.type==='hello')
  host.fire('message',{type:'desk',v:1,at:Date.now(),session:host.peer.session,key:msg.projects[0].key,lease:msg.lease,
   request:'e'.repeat(32),action:'wsSave',params:{path:'.env',version:'1'.repeat(64),text:'APP_LABEL=changed'}})
  return host.calls.filter(c=>c.action.op==='save').length
 })
 await page.waitForFunction(()=>host.peer.intents.some(i=>i.id==='e'.repeat(32)))
 await click('scope')
 assert.ok(await hidden.isChecked())
 await hidden.uncheck()
 await click('save-scope')
 await page.waitForFunction(()=>!host.sent.findLast(m=>m.type==='hello').projects[0].fullFiles)
 await page.evaluate(()=>{host.delayRead=false;host.release()})
 assert.ok((await ask('wsRead',{path:'.env'})).error)
 assert.ok((await ask('wsSave',{...configEdit,version:'2'.repeat(64)})).error)
 assert.ok((await ask('wsRead',{path:'remote.md',server:ssh})).error)
 assert.ok((await ask('wsRead',{path:'README.md'})).data)
 assert.equal(await page.evaluate(()=>host.calls.filter(c=>c.action.op==='save').length),beforeRevocation)
 assert.equal(await page.evaluate(()=>host.sent.some(m=>m.request==='f'.repeat(32)&&m.data)),false)
 await page.evaluate(()=>host.fire('down'))
 await click('scope')
 await page.uncheck('.scope-row[data-folder="p0"] [name=servers]')
 await page.uncheck('#link-lan')
 await click('save-scope')
 await page.waitForFunction(()=>host.lan.length===2)
 assert.equal(await page.evaluate(()=>host.lan.at(-1).peers.length),0)
 assert.ok((await ask('wsServers',{},0,false,true)).error)
 assert.deepEqual(await page.evaluate(()=>host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Phone projects, LAN and Relay, scoped hidden files, versioned saves and revocation during I/O passed.')
} catch(error){
 console.error(errors,await page.evaluate(()=>[host.unexpected,document.querySelector('#link-error')?.textContent,host.sent.at(-1)?.error]))
 throw error
} finally{await browser.close()}
