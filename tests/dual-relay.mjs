// Two production JS bundles with native link.rs, one Flutter client, an
// isolated local relay and a controllable loopback hop to model outages.
import {harness} from './link-harness.mjs'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {createServer} from 'node:http'
import {createServer as createTLS} from 'node:https'
import {inspectWire,loopbackCertificate} from './relay-wire.mjs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {once} from 'node:events'
import assert from 'node:assert/strict'
const here=fileURLToPath(new URL('.',import.meta.url))
const tls=await loopbackCertificate()
const {a,b,errors,token,url,close}=await harness({liveEvents:true})
const pages=[a,b], codes=[], statistics={poll:0,send:0}
const secret=randomBytes(16).toString('hex')
const fixture={
 chat:'CanaryChat_'+randomBytes(8).toString('hex'),
 file:'CanaryText_'+randomBytes(8).toString('hex'),
 name:'CanaryFile_'+randomBytes(8).toString('hex')+'.txt',
 shell:'CanaryTerminal_'+randomBytes(8).toString('hex'),
}
const wire=inspectWire([...Object.values(fixture),'"path":".env"','MODE=demo','Авто с телефона','После изменения','До изменения'])
let local
let mobileOnline=true,dropNextReceipt=false
const click=async (page,cmd)=>{
 await page.locator('[data-do^="link-'+cmd+'"]:visible').first().click()
 await page.locator('#link-panel[aria-busy]').waitFor({state:'hidden'})
}
async function configure(page){
 await click(page,'open')
 await page.fill('#link-url','http://127.0.0.1:'+desktop.address().port)
 await page.click('[data-do="link-method:key"]')
 await page.fill('#link-token',token)
 await click(page,'configure')
 await click(page,'invite')
 codes.push(await page.inputValue('#link-code'))
}
async function control({op,pc=0,id='BS-001',text}){
 const page=pages[pc]
 switch(op){
 case 'bootstrap':return {url:base,token,codes,fixture}
 case 'accept':await click(page,'accept');break
 case 'grant':
  await click(page,'peer:');await click(page,'grant')
  await page.selectOption('#link-access',pc?'read':'project')
  await page.check('#link-consent');await page.check('#link-companion');await click(page,'allow')
  break
 case 'workspace':
  await click(page,'scope')
  await page.check('[name=workspace]')
  await page.check('[name=terminal]')
  await page.check('[name=fullFiles]')
  await page.check('#link-lan')
  await click(page,'save-scope')
  await page.waitForFunction(()=>testbed.lanPort>0)
  local=await wire.local(await page.evaluate(()=>testbed.lanPort))
  return {port:local.port}
 case 'wire':return wire.counts
 case 'savedFile':
  return page.evaluate(()=>({text:testbed.demo,count:testbed.writes,lan:testbed.lanNotifications
   ?.filter(e=>e.type==='message'&&e.data.type==='desk').map(e=>e.data.action)}))
 case 'transient':return {count:statistics.transient||0}
 case 'delta':
  await page.waitForFunction(key=>testbed.running.has(key),id)
  await page.evaluate(({id,text})=>{
   testbed.running.get(id).events.onmessage({kind:'delta',text})
  },{id,text})
  break
 case 'delivery':return {
  polls:statistics.poll,
  ...await page.evaluate(()=>({
   chats:testbed.calls.filter(c=>c.data?.type==='deskResult'&&c.data.action==='chat').length,
   snapshots:testbed.calls.filter(c=>c.data?.type==='hello'&&c.data.snapshot).length,
   helloAgeMs:testbed.calls.filter(c=>c.data?.type==='hello').map(c=>Date.now()-c.data.at).slice(-5),
  })),
 }
 case 'question':
  await page.waitForFunction(key=>testbed.running.has(key),id)
  await page.evaluate(key=>testbed.question(key),id);break
 case 'answer':return {answers:await page.evaluate(()=>testbed.answers.map(a=>a.answer.answers))}
 case 'online':mobileOnline=true;break
 case 'offline':mobileOnline=false;disconnectPhone();break
 case 'drop':dropNextReceipt=true;break
 case 'sleep':await page.evaluate(()=>testbed.offline=true);break
 case 'wake':await page.evaluate(()=>testbed.offline=false);break
 case 'finish':
  await page.waitForFunction(key=>testbed.running.has(key),id)
  await page.evaluate(({id,text})=>testbed.finish(id,false,text||'Готово'),{id,text});break
 case 'jobs':return page.evaluate(()=>({history:testbed.history.map(j=>({id:j.id,access:j.access,model:j.model,prompt:j.prompt,thread:j.thread})),running:[...testbed.running.keys()]}))
 case 'remove':
  // Restore delivery in the same event as revocation. A maintenance timer
  // cannot drain the old request in the gap before the button is clicked.
  await page.evaluate(()=>document.addEventListener('click',()=>{testbed.offline=false},{capture:true,once:true}))
  await click(page,'remove:');break
 case 'unpair':await click(page,'unpair');await click(page,'revoke');break
 default:throw Error(op)
 }
 return {}
}
async function forward(req,res){
 try{
  const phone=!!req.socket.encrypted
  assert.equal(req.method,'POST')
  const bytes=[]
  for await (const chunk of req)bytes.push(chunk)
  const body=Buffer.concat(bytes)
  if(phone&&req.url==='/test/'+secret){
   const data=await control(JSON.parse(body.toString()))
   res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(data))
   return
  }
  assert.ok(['/v1/send','/v1/poll'].includes(req.url))
  if(phone&&!mobileOnline){res.writeHead(503);res.end();return}
  if(phone)statistics[req.url.slice(4)]++
  const headers={Authorization:req.headers.authorization,'Content-Type':'application/json'}
  if(req.headers['x-herness-lifetime']==='presence'){
   if(phone)statistics.transient=(statistics.transient||0)+1
   headers['X-Herness-Lifetime']='presence'
  }
  const upstream=await fetch(url+req.url,{method:'POST',headers,body,redirect:'error'})
  const result=Buffer.from(await upstream.arrayBuffer())
  if(upstream.ok)wire.post(req,body,result)
  if(phone&&req.url==='/v1/send'&&dropNextReceipt){dropNextReceipt=false;res.writeHead(503);res.end();return}
  res.writeHead(upstream.status,{'Content-Type':'application/json'});res.end(result)
 }catch(e){errors.push(e.message.slice(0,200));res.writeHead(500);res.end('{}')}
}
// Only the Flutter test isolate trusts the disposable certificate. The
// desktop's native verifier and all system trust stores remain unchanged.
const proxy=createTLS(tls,forward), desktop=createServer(forward)
const disconnectPhone=wire.sockets(proxy,url,{enabled:()=>mobileOnline})
const disconnectDesktop=wire.sockets(desktop,url)
proxy.on('upgrade',()=>{if(mobileOnline)statistics.stream=(statistics.stream||0)+1})
let base
try{
 for(const listener of [desktop,proxy]){
  listener.listen(0,'127.0.0.1')
  await once(listener,'listening')
 }
 base='https://127.0.0.1:'+proxy.address().port
 for(const p of pages)await configure(p)
 const child=spawn('flutter',['test','--no-pub','-r','expanded','test/dual_relay.dart'],{
  stdio:'inherit',cwd:resolve(here,'../mobile'),env:{...process.env,HERNESS_TEST_ORIGIN:base+'/test/'+secret,HERNESS_TEST_CA:tls.ca.toString('base64')}
 })
 const [exit]=await once(child,'close')
 assert.deepEqual(errors,[])
 assert.equal(exit,0,'Flutter interoperability')
 assert.ok(statistics.stream>=3,'Expected initial WebSocket, reconnect and restart')
 for (const page of pages)assert.ok(await page.evaluate(()=>testbed.notifications?.includes('changed')),'Desktop never received a live notification')
 for(const name of ['https','wss','desktop','events','lanIn','lanOut'])assert.ok(wire.counts[name]>0,'Missing encrypted messages on '+name)
 console.log('Flutter HTTPS',statistics,'verified opaque envelopes',wire.counts)
 process.exitCode=exit??1
}finally{
 disconnectPhone();disconnectDesktop();local?.close()
 proxy.close();desktop.close();await close()
}
