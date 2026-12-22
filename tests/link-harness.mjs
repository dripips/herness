// Optional fixture for tests/link.mjs. Build only the native transport with
// node tests/link-harness.mjs --build. No Tauri or live Codex session needed.
import {chromium} from 'playwright-core'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {existsSync} from 'node:fs'
import {copyFile,mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {delimiter,join,resolve} from 'node:path'
import {createInterface} from 'node:readline'
import {fileURLToPath,pathToFileURL} from 'node:url'

const root=fileURLToPath(new URL('../',import.meta.url))
const exe='link-bridge'+(process.platform==='win32'?'.exe':'')
const binary=join(root,'.tools',exe)

async function build(){
 const dir=await mkdtemp(join(tmpdir(),'herness-bridge-build-'))
 try{
  const manifest=await readFile(join(root,'src-tauri/Cargo.toml'),'utf8')
  const deps=manifest.split(/\r?\n/).filter(s=>/^\[(dependencies|target\.)|^(mdns-sd|if-addrs|base64|crypto_box|x25519-dalek|ureq|rustls|rustls-platform-verifier|tungstenite|url|zeroize|serde|serde_json|libc|windows-sys) =/.test(s))
  const src=JSON.stringify(join(root,'tests/link-bridge.rs'))
  await writeFile(join(dir,'Cargo.toml'),[
   '[package]','name = "herness-link-bridge"','version = "0.0.0"','edition = "2021"',
   '[[bin]]','name = "link-bridge"','path = '+src,...deps
  ].join('\n'))
  await copyFile(join(root,'src-tauri/Cargo.lock'),join(dir,'Cargo.lock'))
  const env={...process.env,CARGO_TARGET_DIR:join(dir,'target')}
  const cargo=join(root,'.tools/cargo')
  if(existsSync(join(cargo,'bin','cargo'+(process.platform==='win32'?'.exe':'')))){
   env.CARGO_HOME=cargo
   env.RUSTUP_HOME=join(root,'.tools/rustup')
   env.PATH=join(cargo,'bin')+delimiter+env.PATH
  }
  await new Promise((ok,fail)=>{
   const child=spawn('cargo',['build','--quiet'],{cwd:dir,env,stdio:'inherit'})
   child.once('error',fail)
   child.once('exit',code=>code===0?ok():fail(Error('Bridge build failed: '+code)))
  })
  await mkdir(join(root,'.tools'),{recursive:true})
  const next=binary+'.'+process.pid
  await copyFile(join(dir,'target/debug',exe),next)
  try{await rename(next,binary)}finally{await rm(next,{force:true})}
  console.log('Built',binary)
 }finally{await rm(dir,{recursive:true,force:true})}
}

if(resolve(process.argv[1]||'')===fileURLToPath(import.meta.url)&&process.argv.includes('--build'))await build()

export function bridge(dir,observe){
 const child=spawn(binary,[dir],{stdio:['pipe','pipe','inherit']})
 const pending=[]
 let stopped
 const fail=error=>{
  stopped=error
  for(const entry of pending.splice(0))entry.reject(error)
 }
 const closed=new Promise(resolve=>child.once('close',code=>{
  fail(Error('Native bridge closed: '+code))
  resolve()
 }))
 child.on('error',fail)
 child.stdin.on('error',fail)
 createInterface({input:child.stdout}).on('line',line=>{
  let result
  try{result=JSON.parse(line)}catch(e){return fail(e)}
  if(result.event)return observe(result)
  const entry=pending.shift()
  if(!entry)return fail(Error('Unsolicited bridge response'))
  try{
   if(result.ok)entry.resolve(result.value)
   else entry.reject(Error(result.error))
  }catch(e){entry.reject(e)}
 })
 return {
  call:req=>new Promise((resolve,reject)=>{
   if(stopped)return reject(stopped)
   pending.push({resolve,reject})
   child.stdin.write(JSON.stringify(req)+'\n')
  }),
  async close(){
   child.stdin.end()
   const timer=setTimeout(()=>child.kill(),1000)
   try{await closed}finally{clearTimeout(timer)}
  }
 }
}

function host({id,name,liveEvents,pollTimer}){
 const cwd='/tmp/'+id
 const running=new Map(),history=[],answers=[]
 const graph={ready:true,version:'0.9.61',updated:Math.floor(Date.now()/1000),files:0,nodes:0,edges:0,skipped:0,hits:[]}
 const testbed=window.testbed={running,history,answers,auth:'chatgpt',offline:false,calls:[],
  git:{branch:'main',commit:'a'.repeat(40),dirty:false},
  finish(id,failed=false,text='Всё готово'){
   const job=running.get(id)
   if(!job)throw Error('Missing job '+id)
   running.delete(id)
   if(failed)job.reject(Error('Прервано'))
   else job.resolve({thread:'thread-'+id,text,tokens:100,observations:[]})
  },
  question(id){
   running.get(id).events.onmessage({kind:'question',key:'q1',questions:[
    {id:'platform',question:'Для какой платформы собрать приложение?',header:'Платформа',isOther:false,
     options:[{label:'Обе',description:'macOS и Windows'},{label:'Windows',description:'Только ПК'}]},
    {id:'name',question:'Как назвать сборку?',header:'Имя сборки',options:[],isOther:true}
   ]})
  }
 }
 if(!sessionStorage.saved)sessionStorage.saved=JSON.stringify({pid:id,mode:'auto',inboxSettings:{name},
  projects:[{id,name:'Demo Shop',cwd,code:'BS',counter:0,tasks:[],memo:[],pinned:[],sel:null}]})
 const interval=window.setInterval.bind(window)
 window.setInterval=(callback,ms,...args)=>ms===3000&&!pollTimer?0:interval(callback,ms,...args)
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d={})=>{
  switch(cmd){
   // The transport and permissions are real. No test input reaches a shell.
   case 'paste_attachment':{
    // The dual-relay fixture sends a UTF-8 note. Never open a file from disk.
    if(!/^CanaryFile_[a-f0-9]{16}\.txt$/.test(d.name))throw Error('Unexpected attachment')
    const bytes=Uint8Array.from(atob(d.base64),c=>c.charCodeAt(0))
    return {name:d.name,size:bytes.length,id:crypto.randomUUID().replaceAll('-',''),kind:'text',text:new TextDecoder().decode(bytes)}
   }
   case 'pty_open':{
    if(d.cwd!==cwd||d.profile)throw Error('Incorrect terminal target')
    return {id:testbed.pty=crypto.randomUUID().replaceAll('-','')}
   }
   case 'pty_write':
    if(!testbed.pty||d.id!==testbed.pty)throw Error('Unexpected terminal')
    testbed.typed=(testbed.typed||'')+d.text
    return
   case 'pty_read':{
    if(!testbed.pty||d.id!==testbed.pty)throw Error('Unexpected terminal')
    const text=testbed.typed||''
    return {text,next:new TextEncoder().encode(text).length,done:false,more:false,exit:null,dropped:false}
   }
   case 'pty_stop':
    if(d.id===testbed.pty)delete testbed.pty
    return
   case 'workbench_files':{
    if(d.cwd===cwd&&d.action.path==='.env'&&d.action.op==='read')
     return {version:'3'.repeat(64),text:'MODE=demo',writable:true,eol:'LF'}
    if(d.cwd!==cwd||d.action.path!=='demo.md')throw Error('Incorrect workspace')
    const version='1'.repeat(64)
    if(d.action.op==='read')return {version,text:testbed.demo??'До изменения',writable:true,eol:'LF'}
    if(d.action.op==='save'&&d.action.version===version){
     testbed.demo=d.action.text
     testbed.writes=(testbed.writes||0)+1
     return {version:'2'.repeat(64)}
    }
    throw Error('Unexpected file operation')
   }
   case 'lan_link':{
    const generation=testbed.lanGeneration=crypto.randomUUID()
    testbed.lanEvents=d.events
    testbed.lanPort=null
    testbed.lanRoutes=new Map()
    const result=await window.nativeLink({op:'lan',generation,peers:d.peers})
    if(testbed.lanGeneration===generation)testbed.lanPort=result.port??null
    return result
   }
   case 'watch_link':
    // Existing manual-sync suites intentionally suspend delivery. The
    // stream test uses the same native channel as the desktop.
    if(!liveEvents)return
    testbed.generation=crypto.randomUUID()
    testbed.events=d.events
    return window.nativeLink({op:'watch',generation:testbed.generation})
   case 'load_state':return JSON.parse(sessionStorage.saved)
   case 'save_state':sessionStorage.saved=JSON.stringify(d.data);return
   case 'device_link':
    testbed.calls.push(structuredClone(d.req))
    if(testbed.offline&&(d.req.op==='poll'||(d.req.op==='send'&&
       !(d.req.data?.session&&testbed.lanRoutes?.get(d.req.to)===d.req.data.session))))throw Error('Сервер связи недоступен.')
    return window.nativeLink(d.req)
   case 'inspect':return {auth:testbed.auth,models:['gpt-6.2-sol','gpt-6.3-astra','gpt-6-luna','gpt-6.1-terra']}
   case 'git_info':return structuredClone(testbed.git)
   case 'list_skills':return {installed:[],items:[]}
   case 'graph_refresh':return graph
   case 'memory_find':return {hits:[],total:0,count:0,next:null,graph,semantic:{state:'ready',indexed:0,total:0}}
   case 'estimate_tokens':return Math.ceil(d.text.length/3)
   case 'desktop_notify':return
   case 'launch':
    if(d.req.cwd!==cwd||running.has(d.id))throw Error('Incorrect launch routing')
    history.push({id:d.id,runId:d.runId,...structuredClone(d.req)})
    d.events.onmessage({kind:'thread',thread:'thread-'+d.id})
    return new Promise((resolve,reject)=>running.set(d.id,{...d,resolve,reject}))
   case 'answer_question':{
    const job=running.get(d.id)
    if(!job||job.runId!==d.runId||job.req.cwd!==d.cwd)throw Error('Incorrect answer routing')
    answers.push(structuredClone(d))
    job.events.onmessage({kind:'resolved',key:d.answer.key})
    return
   }
   case 'stop':
    if(running.get(d.id)?.runId!==d.runId)throw Error('Incorrect stop routing')
    testbed.finish(d.id,true);return
   default:throw Error('Unexpected '+cmd)
  }
 }}}
}

export async function harness({liveEvents=false,pollTimer=liveEvents,account,clock}={}){
 if(!existsSync(binary)){
  console.log('SKIP native link integration: run node tests/link-harness.mjs --build first')
  process.exit(0)
 }
 const {start}=await import('../relay/server.mjs')
 const tmp=await mkdtemp(join(tmpdir(),'herness-devices-'))
 const token=randomBytes(32).toString('base64url'),errors=[],clients=[]
 let relay,browser
 async function close(){
  try{await browser?.close()}finally{
   await Promise.all(clients.map(c=>c.close()))
   try{await relay?.close()}finally{await rm(tmp,{recursive:true,force:true})}
  }
 }
 async function device(id,name){
  const client=bridge(join(tmp,id),result=>{
   if(page.isClosed())return
   page.evaluate(({event,generation,value})=>{
    if(event==='lan'){
     if(window.testbed?.lanGeneration!==generation)return
     ;(testbed.lanNotifications??=[]).push(value)
     if(value.type==='up')testbed.lanRoutes.set(value.from,value.session)
     if(value.type==='down')testbed.lanRoutes.delete(value.from)
     return testbed.lanEvents.onmessage(value)
    }
    if(window.testbed?.generation!==generation)return
    ;(testbed.notifications??=[]).push(event)
    testbed.events.onmessage(event)
   },result).catch(e=>{if(!page.isClosed())errors.push(String(e))})
  })
  clients.push(client)
  // The host derives its advertised OS from the webview's user agent.
  const platform=id==='one'?'Macintosh; Intel Mac OS X 10_15_7':'Windows NT 10.0; Win64; x64'
  const userAgent='Mozilla/5.0 ('+platform+') AppleWebKit/537.36 (KHTML, like Gecko) Chrome/'+browser.version()+' Safari/537.36'
  const page=await browser.newPage({viewport:{width:1340,height:850},locale:'ru-RU',timezoneId:'Europe/Stockholm',userAgent})
  page.setDefaultTimeout(5000)
  page.on('pageerror',e=>errors.push(id+' '+String(e)))
  page.on('console',m=>{if(m.type()==='error')errors.push(id+' '+m.text())})
  await page.exposeFunction('nativeLink',client.call)
  await page.addInitScript(host,{id,name,liveEvents,pollTimer})
  await page.goto(pathToFileURL(join(root,'dist/index.html')).href)
  return page
 }
 try{
  const options={token,dbPath:join(tmp,'relay.sqlite'),clock}
  if(account){
   options.accountFile=join(tmp,'account.json')
   await writeFile(options.accountFile,JSON.stringify(account),{mode:0o600})
  }
  relay=await start({...options,port:0})
  browser=await chromium.launch({channel:'chrome',headless:true})
  const a=await device('one','Рабочий Mac')
  const b=await device('two','Рабочий ПК')
  async function restartRelay(){
   const port=relay.port
   await relay.close()
   relay=await start({...options,port})
  }
  return {a,b,errors,close,token,url:relay.url,restartRelay}
 }catch(e){await close();throw e}
}
