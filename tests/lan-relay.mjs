// Real Flutter phone ↔ Rust desktop over a loopback WebSocket and a disposable
// local Relay. Discovery events are injected so no service touches the LAN.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp,rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {start} from '../relay/server.mjs'
import {bridge} from './link-harness.mjs'
import {inspectWire} from './relay-wire.mjs'

const dir=await mkdtemp(join(tmpdir(),'herness-lan-loopback-'))
const random=()=>randomBytes(16).toString('hex')
const token=randomBytes(32).toString('base64url'),session=random(),lease=random(),key=random(),nonce=random()
const route='/test/'+random()
const options={dbPath:join(dir,'relay.sqlite'),token}
const incoming=[]
const wire=inspectWire([session,lease,key,nonce,'Loopback','lanChallenge','lanConfirm','lanReady','wsSave','requestPresence'])
let localHop
const desktop=bridge(join(dir,'desktop'),({event,value})=>{
 if(event==='lan'&&value.type==='message')incoming.push(value)
})
let relay,origin,info,phone,cursor=0
async function read(local,type){
 for(let attempt=0;attempt<120;attempt++){
  let packets
  if(local)packets=incoming.splice(0)
  else{
   const page=await desktop.call({op:'poll',after:cursor})
   cursor=page.cursor
   packets=page.messages
  }
  for(const {from,data} of packets){
   if(phone)assert.equal(from,phone)
   if(type==='join')assert.equal(data.nonce,nonce)
   else assert.equal(data.session,session)
   assert.equal(data.lanSeq,undefined)
   assert.equal(data.lanNonce,undefined)
   if(!local)assert.notEqual(data.action,'wsSave','Dropped mutation replayed on Relay')
   if(data.type===type){
    phone=from
    return data
   }
  }
  await delay(20)
 }
 throw Error('Timed out waiting for '+type+' via '+(local?'LAN':'Relay'))
}
async function send(data,local){
 const result=await desktop.call({op:'send',to:phone,data:{...data,v:1,session,at:Date.now()}})
 assert.equal(result.lan===true,local)
}
async function hello(local){
 await send({type:'hello',lease,platform:'macOS',name:'Fixture',projects:[
  {key,name:'Loopback',companion:true,access:'project'}
 ],path:local?'lan':'relay'},local)
}
async function control(op){
 switch(op){
 case 'bootstrap':return {url:origin,token,code:['HN1',info.id,nonce,Date.now()].join('.')}
 case 'accept':
  await read(false,'join')
  await send({type:'paired',name:'Fixture',nonce},false)
  await hello(false)
  break
 case 'lan':{
  const {port}=await desktop.call({op:'lan',peers:[{id:phone,session}]})
  localHop=await wire.local(port)
  return {port:localHop.port}
 }
 case 'presence':
  assert.equal((await read(true,'hello')).requestPresence,true)
  await hello(true)
  break
 case 'offline':await relay.close();relay=null;break
 case 'online':relay=await start({...options,port:Number(new URL(origin).port)});break
 case 'drop':
  assert.equal((await read(true,'desk')).action,'wsSave')
  await desktop.call({op:'lan',peers:[]})
  break
 case 'localTasks':case 'relayTasks':{
  const local=op==='localTasks'
  const {request,action,key:project}=await read(local,'desk')
  assert.equal(action,'tasks')
  assert.equal(project,key)
  await send({type:'deskResult',request,action,key,data:{tasks:[],total:0,path:local?'lan':'relay'}},local)
  break
 }
 default:throw Error(op)
 }
 return {}
}
const controlServer=createServer(async(req,res)=>{
 try{
  assert.equal(req.method,'POST')
  assert.equal(req.url,route)
  const chunks=[]
  for await(const chunk of req)chunks.push(chunk)
  const result=await control(JSON.parse(Buffer.concat(chunks).toString()).op)
  res.writeHead(200,{'Content-Type':'application/json'})
  res.end(JSON.stringify(result))
 }catch(error){console.error(error);res.writeHead(500);res.end('{}')}
})
try{
 relay=await start({...options,port:0})
 origin=relay.url
 info=await desktop.call({op:'configure',url:origin,token})
 controlServer.listen(0,'127.0.0.1')
 await once(controlServer,'listening')
 const address='http://127.0.0.1:'+controlServer.address().port+route
 const child=spawn('flutter',['test','--no-pub','-r','expanded','test/lan_live.dart'],{
  cwd:new URL('../mobile/',import.meta.url),stdio:'inherit',
  env:{...process.env,HERNESS_TEST_ORIGIN:address}
 })
 const [exit]=await once(child,'close')
 if(exit===0){
  assert.ok(wire.counts.lanIn>=5&&wire.counts.lanOut>=4,'Missing LAN handshake or application frames')
  console.log('Verified opaque LAN frames',wire.counts.lanIn,wire.counts.lanOut)
 }
 process.exitCode=exit??1
}finally{
 localHop?.close()
 controlServer.close()
 await desktop.close()
 await relay?.close()
 await rm(dir,{recursive:true,force:true})
}
