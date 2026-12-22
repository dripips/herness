// Desktop dialog against a fully in-memory native boundary. No SSH, no CA,
// no real network, no clipboard interaction outside this isolated page.
import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium,webkit} from 'playwright-core'

const engine=process.env.HERNESS_TEST_BROWSER||'chromium'
assert.ok(['chromium','webkit'].includes(engine),'HERNESS_TEST_BROWSER must be chromium or webkit')
const browser=engine==='webkit'
 ? await webkit.launch({headless:true,executablePath:process.env.HERNESS_WEBKIT_PATH||undefined})
 : await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1280,height:940},locale:'ru-RU'})
page.setDefaultTimeout(4500)
const errors=[]
page.on('pageerror',err=>errors.push(String(err)))
await page.route(/^https?:/,r=>{errors.push('Unexpected request');return r.abort()})
await page.addInitScript(()=>{
 const token=crypto.randomUUID().replaceAll('-','')+'-test-value'
 const h=window.host={calls:[],auth:[],id:'a'.repeat(64),url:'',leaked:false,
  peer:{id:'b'.repeat(64),session:'c'.repeat(32),name:'iPhone',platform:'iOS',lan:true,grants:[],notes:[],projects:[]},
  hello:()=>({type:'hello',session:h.peer.session,v:1,lease:'f'.repeat(32),platform:'iOS',projects:[],name:'iPhone',version:'0.7.8',at:Date.now()}),
  local(type){h.lan.onmessage({type,session:h.peer.session,from:h.peer.id,data:h.hello()})},
  safe:()=>!h.leaked&&![document.documentElement.outerHTML,document.body.innerText,location.href,JSON.stringify([h.db,localStorage,sessionStorage])].some(x=>x.includes(token)),
  masked:()=>{const el=document.querySelector('#relay-key');return el?.type==='password'&&el?.value===token}
 }
 for(const level of ['debug','log','error','warn','info']){
  const original=console[level]
  console[level]=(...args)=>{if(args.some(x=>String(x).includes(token)))h.leaked=true;else original(...args)}
 }
 Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{h.copied=text===token}}})
 const info=()=>({id:h.id,url:h.url,configured:!!h.url})
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  if(cmd!=='device_link'||d.req.op!=='configure'){
   if(JSON.stringify(d??{}).includes(token))h.leaked=true
  }
  switch(cmd){
   case 'load_state':{
    h.db={pid:'p',mode:'auto',projects:[{id:'p',name:'Проект',cwd:'/fixture/project',code:'QA',tasks:[],memo:[],pinned:[],counter:0}]}
    if(sessionStorage.paired){
     h.url='https://original.example.com'
     h.db.network={id:h.id,url:h.url,enabled:true,cursor:0,peers:[h.peer],outgoing:[],declined:[]}
    }
    return h.db
   }
   case 'save_state':h.db=d.data;return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36},models:['gpt-6.2-sol']}
   case 'graph_refresh':return {ready:true,hits:[]}
   case 'memory_find':return {hits:[],total:0,count:0,next:null,graph:{ready:true,hits:[]}}
   case 'list_skills':return []
   case 'watch_link':h.stream=d.events;return
   case 'lan_link':h.lan=d.events;return {enabled:true}
   case 'device_link':{
    const r=d.req
    if(r.op==='info')return info()
    if(r.op==='poll'){
     if(h.remote){h.remote=false;return {cursor:r.after+1,messages:[{seq:r.after+1,from:h.peer.id,data:h.hello()}]}}
     return {cursor:r.after,messages:[]}
    }
    if(r.op==='send')return {}
    if(['login','configure','reauth'].includes(r.op)){
     h.auth.push({op:r.op,url:r.url,generated:r.token===token})
     if(h.reject)throw 'Ошибка подключения'
     h.url=r.url
     return info()
    }
    throw Error('Unexpected device operation')
   }
   case 'relay_setup':{
    const {events,req}=d
    if(!(events instanceof window.__TAURI__.core.Channel)||typeof events.onmessage!=='function')throw Error('Missing channel')
    h.calls.push(req)
    if(req.op==='terms')return {}
    if(req.op==='check'){
     events.onmessage('ssh')
     if(h.failed)throw 'Подтверди ключ хоста в OpenSSH. <img id="unsafe">'
     h.target='https://'+req.host
     return h.existing?{status:'existing',url:h.target}:{status:'ready',url:h.target,plan:'d'.repeat(32)}
    }
    if(req.op==='install'){
     h.events=events
     if(h.pause)await new Promise(resolve=>{h.next=resolve})
     if(h.abort)throw 'Проверь сервер ещё раз'
     return {url:h.target,token,status:h.retry?'unverified':'installed',warning:h.retry?'Проверь HTTPS':undefined}
    }
    if(req.op==='verify'){
     if(h.failVerify)throw 'Проверка недоступна'
     return {url:h.target,status:'installed'}
    }
    throw Error('Unexpected setup operation')
   }
   default:throw Error(cmd)
  }
 }}}
})
const click=cmd=>page.locator('[data-relay="'+cmd+'"]').click()
const open=()=>page.locator('[data-do="link-open"]:visible').first().click()
const setup=()=>page.locator('[data-do="link-relay-setup"]').click()
const state=patch=>page.evaluate(patch=>Object.assign(host,patch)&&true,patch)
const safe=async()=>assert.equal(await page.evaluate(()=>host.safe()),true)
const key=async()=>{await page.waitForSelector('#relay-key');assert.ok(await page.evaluate(()=>host.masked()));await safe()}
const shots=process.env.SHOTS
const shot=async label=>{
 assert.ok(await page.locator('#modal').evaluate(m=>m.scrollWidth<=m.clientWidth+1),'Modal width '+label)
 if(shots)await page.locator('#modal').screenshot({path:resolve(shots,label+'.png'),animations:'disabled'})
}
const address='relay.example.com'
const check=async host=>{
 await page.fill('#relay-host',host)
 await click('check')
}
const install=async()=>{
 await page.check('#relay-agree')
 await click('install')
}
try{
 if(shots)await mkdir(shots,{recursive:true})
 await page.goto(pathToFileURL(resolve(process.env.HERNESS_TEST_DIST||'dist','index.html')).href)
 await open();await shot('entry');await setup();await shot('target')
 assert.match(await page.textContent('#relay-setup'),/Сквозное шифрование/)
 assert.match(await page.textContent('#relay-setup'),/HTTPS и WSS/)
 for(const host of ['https://x.example.com/path','https://user@example.com','http://x.example.com','x.example.com:22','https://example.com?x','999.0.0.1','-x.example.com']){
  await check(host)
  assert.ok(await page.isVisible('#link-error'))
 }
 assert.deepEqual(await page.evaluate(()=>host.calls),[])
 await page.locator('#relay-setup summary').click()
 await page.fill('#relay-user','deploy')
 await page.fill('#relay-port','65536')
 await check(address)
 assert.deepEqual(await page.evaluate(()=>host.calls),[])
 await page.fill('#relay-port','2222')
 await state({failed:true})
 await check(address)
 assert.match(await page.textContent('#link-error'),/OpenSSH/)
 assert.equal(await page.locator('#unsafe').count(),0)
 await state({failed:false})
 await page.fill('#relay-host',' HTTPS://RELAY.example.com/ ')
 await page.press('#relay-host','Enter')
 await page.waitForSelector('#relay-agree')
 assert.deepEqual(await page.evaluate(()=>host.calls.at(-1)),{op:'check',host:address,user:'deploy',port:2222})
 await shot('review')
 assert.ok(await page.isDisabled('[data-relay=install]'))
 await click('terms')
 assert.deepEqual(await page.evaluate(()=>host.calls.at(-1)),{op:'terms'})
 await state({abort:true})
 await install()
 assert.ok(await page.isVisible('#relay-host'))
 assert.equal(await page.inputValue('#relay-user'),'deploy')
 await state({abort:false,pause:true,retry:true})
 await check(address)
 assert.ok(await page.isDisabled('[data-relay=install]'))
 await install()
 assert.deepEqual(await page.evaluate(()=>host.calls.at(-1)),{op:'install',plan:'d'.repeat(32),accepted:true})
 for(const step of ['ssh','docker','build','tls','start','verify']){
  await page.evaluate(step=>host.events.onmessage(step),step)
  assert.equal(await page.locator('.relay-progress li[aria-current]').count(),1)
  if(step==='tls')await shot('progress')
 }
 await page.keyboard.press('Escape')
 await page.click('#modal header [data-do=close]')
 assert.ok(await page.isVisible('.relay-progress'))
 await page.evaluate(()=>host.next())
 await key();await shot('unverified')
 await page.keyboard.press('Escape');await key()
 await page.mouse.click(10,10);await key()
 await page.evaluate(()=>document.querySelector('dialog').close())
 await page.waitForSelector('dialog[open] #relay-key')
 await key()
 await click('reveal')
 assert.equal(await page.getAttribute('#relay-key','type'),'text')
 await click('reveal');await click('copy')
 assert.ok(await page.evaluate(()=>host.copied))
 await state({failVerify:true});await click('verify');await key()
 await state({failVerify:false});await click('verify');await key()
 assert.deepEqual(await page.evaluate(()=>host.calls.at(-1)),{op:'verify',plan:'d'.repeat(32)})
 assert.equal(await page.evaluate(()=>host.calls.filter(x=>x.op==='install').length),2)
 assert.ok(await page.isDisabled('[data-relay=connect]'))
 assert.deepEqual(await page.evaluate(()=>host.auth),[])
 await shot('success')
 await page.check('#relay-saved')
 await state({reject:true});await click('connect');await key()
 assert.match(await page.textContent('#link-error'),/подключения/)
 await state({reject:false});await click('connect')
 await page.waitForSelector('[data-do=link-invite]')
 assert.deepEqual(await page.evaluate(()=>host.auth.at(-1)),{op:'configure',url:'https://'+address,generated:true})
 await safe()

 // Never overwrite an existing deployment. Ordinary login stays accessible.
 await page.reload();await open();await setup()
 await state({existing:true})
 await check('192.0.2.15')
 assert.deepEqual(await page.evaluate(()=>host.calls.at(-1)),{op:'check',host:'192.0.2.15',user:'root',port:22})
 assert.equal(await page.locator('[data-relay=install]').count(),0)
 await click('login')
 assert.equal(await page.inputValue('#link-url'),'https://192.0.2.15')
 await page.fill('#link-login','demo')
 await page.fill('#link-password','fixture')
 await page.click('[data-do=link-configure]')
 await page.waitForSelector('[data-do=link-invite]')
 assert.equal(await page.evaluate(()=>host.auth.at(-1).op),'login')
 await page.click('[data-do=link-reauth]')
 assert.ok(await page.locator('#link-url').evaluate(e=>e.readOnly))
 await page.fill('#link-login','demo')
 await page.fill('#link-password','fixture')
 await page.click('[data-do=link-configure]')
 await page.waitForSelector('[data-do=link-invite]')
 assert.equal(await page.evaluate(()=>host.auth.at(-1).op),'reauth')
 await page.reload();await open()
 await page.click('[data-do="link-method:key"]')
 await page.fill('#link-url','https://'+address)
 await page.fill('#link-token','x'.repeat(43))
 await page.click('[data-do=link-configure]')
 await page.waitForSelector('[data-do=link-invite]')
 assert.deepEqual(await page.evaluate(()=>host.auth.at(-1)),{op:'configure',url:'https://'+address,generated:false})
 await safe()

 // A network configured elsewhere during the installation wins.
 await page.reload();await open();await setup()
 await check(address);await install();await key()
 await state({url:'https://configured.example.com'})
 await page.check('#relay-saved');await click('connect')
 assert.equal(await page.locator('[data-relay=connect]').count(),0)
 assert.deepEqual(await page.evaluate(()=>host.auth),[])
 await key()
 await safe()

 // A local phone is not a confirmed Relay connection after losing LAN.
 await page.evaluate(()=>{sessionStorage.paired='yes'})
 await page.reload();await open()
 await page.waitForFunction(()=>host.lan&&host.stream)
 await page.evaluate(()=>{host.stream.onmessage('ready');host.local('up');host.local('message')})
 await page.waitForFunction(()=>document.querySelector('.link-desc')?.textContent.includes('HTTPS + WSS'))
 assert.match(await page.textContent('.link-desc'),/В реальном времени/)
 assert.equal(await page.textContent('.link-state'),'Локальная сеть')
 await shot('devices')
 await page.evaluate(()=>host.local('down'))
 assert.equal(await page.textContent('.link-state'),'Жду Relay')
 await page.evaluate(()=>{host.remote=true;host.stream.onmessage('changed')})
 await page.waitForFunction(()=>document.querySelector('.link-state')?.textContent==='Через Relay')
 await page.click('.link-peer')
 assert.match(await page.textContent('.link-desc'),/Через Relay · Сквозное шифрование/)
 await page.click('[data-do=link-back]')
 await setup()
 await page.setViewportSize({width:320,height:600})
 await page.click('#relay-setup summary')
 await shot('target-small')
 await check(address);await shot('review-small')
 await page.check('#relay-agree')
 await page.evaluate(()=>host.local('up'))
 assert.ok(await page.isChecked('#relay-agree'))
 await click('install')
 await key()
 await page.evaluate(()=>{host.local('down');host.stream.onmessage('changed')})
 await key();await shot('success-small')
 assert.equal(await page.locator('[data-relay=connect]').count(),0)
 await page.check('#relay-saved');await click('done')
 assert.equal(await page.locator('.link-peer').count(),1)
 assert.deepEqual(await page.evaluate(()=>[host.auth,host.db.network.url,host.db.network.peers[0].session]),[[],'https://original.example.com','c'.repeat(32)])
 await safe()
 assert.deepEqual(errors,[])
 console.log('Relay setup • SSH checks, consent, gated install, reconnect, protected key, existing server, LAN to Relay and preserved pairing passed')
}finally{await browser.close()}
