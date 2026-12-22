// Test-only endpoints. Both ends are loopback fixtures, and no production
// device keys are available here. Observe at the Relay boundary *after* TLS,
// and on the local socket *after* WebSocket framing has been removed.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const {WebSocket,WebSocketServer}=createRequire(new URL('../relay/package.json',import.meta.url))('ws')

export async function loopbackCertificate(){
 const dir=await mkdtemp(join(tmpdir(),'herness-test-https-'))
 try{
  const path=name=>join(dir,name)
  await writeFile(path('fixture.cnf'),[
   '[req]','distinguished_name=dn','prompt=no','[dn]','CN=localhost',
   '[root]','basicConstraints=critical,CA:TRUE','keyUsage=critical,keyCertSign,cRLSign',
   '[server]','basicConstraints=critical,CA:FALSE','keyUsage=critical,digitalSignature,keyEncipherment',
   'extendedKeyUsage=serverAuth','subjectAltName=IP:127.0.0.1',
  ].join('\n'))
  const openssl=(...args)=>{
   const result=spawnSync('openssl',args,{cwd:dir})
   assert.equal(result.status,0,'OpenSSL CLI required to generate a disposable loopback certificate')
  }
  const request=['req','-new','-newkey','rsa:2048','-nodes','-config','fixture.cnf']
  openssl(...request,'-x509','-days','1','-subj','/CN=Herness Test','-extensions','root','-keyout','ca.key','-out','ca.pem')
  openssl(...request,'-keyout','key.pem','-out','server.csr')
  openssl('x509','-req','-in','server.csr','-CA','ca.pem','-CAkey','ca.key','-CAcreateserial',
   '-days','1','-extfile','fixture.cnf','-extensions','server','-out','cert.pem')
  return {ca:await readFile(path('ca.pem')),cert:await readFile(path('cert.pem')),key:await readFile(path('key.pem'))}
 }finally{await rm(dir,{recursive:true,force:true})}
}

export function inspectWire(markers){
 const probes=markers.flatMap(text=>[
  Buffer.from(text),Buffer.from(Buffer.from(text).toString('base64'))
 ])
 const counts={https:0,wss:0,desktop:0,events:0,lanIn:0,lanOut:0,poll:0}
 const check=data=>{
  const raw=Buffer.from(data)
  assert.ok(!probes.some(p=>raw.includes(p)),'Application fixture visible outside a device envelope')
 }
 const box=(value,route)=>{
  assert.ok(typeof value==='string'&&/^v1\.[a-f0-9]{64}\.[A-Za-z0-9_-]+$/.test(value),'Expected one device envelope')
  check(value)
  const packet=Buffer.from(value.slice(68),'base64url')
  assert.ok(packet.length>=40,'Truncated device envelope')
  check(packet) // Do not mistake plain Base64 transport for a sealed message.
  counts[route]++
 }
 function post(req,body,result){
  check(JSON.stringify(req.headers))
  check(body)
  check(result)
  const packet=JSON.parse(body),reply=JSON.parse(result)
  const send=req.url==='/v1/send'
  assert.deepEqual(Object.keys(packet).sort(),[send?'body':'after','to'])
  assert.match(packet.to,/^[a-f0-9]{64}$/)
  if(send){
   box(packet.body,req.socket.encrypted?'https':'desktop')
   assert.deepEqual(Object.keys(reply),['seq'])
  }else{
   assert.deepEqual(Object.keys(reply),['messages'])
   for(const row of reply.messages){
    assert.deepEqual(Object.keys(row).sort(),['body','seq'])
    box(row.body,'poll')
   }
  }
 }
 // This forwards complete messages, so TCP fragmentation and client masking
 // cannot hide a plaintext payload from the assertions.
 function sockets(listener,origin,{lan=false,enabled=()=>true}={}){
  const target=new URL(lan?'/herness':'/v1/events',origin)
  assert.equal(target.hostname,'127.0.0.1')
  target.protocol='ws:'
  const hub=new WebSocketServer({noServer:true,clientTracking:false,perMessageDeflate:false})
  const closeAll=new Set()
  listener.on('upgrade',(req,socket,head)=>{
   if(!enabled()||req.url!==target.pathname)return socket.destroy()
   check(JSON.stringify(req.headers))
   if(lan)assert.ok(!req.headers.authorization,'No Relay credential belongs on the LAN')
   const headers={}
   if(!lan)for(const h of ['authorization','x-herness-inbox','x-herness-delivery'])headers[h]=req.headers[h]
   const peer=new WebSocket(target,{headers,perMessageDeflate:false})
   let client
   const close=()=>{
    if(!closeAll.delete(close))return
    if(client)client.terminate()
    else socket.destroy()
    peer.terminate()
   }
   closeAll.add(close)
   socket.on('error',close).once('close',close)
   peer.on('error',close).once('close',close)
   peer.once('open',()=>hub.handleUpgrade(req,socket,head,ws=>{
    client=ws
    ws.on('error',close).once('close',close)
    ws.on('message',(data,binary)=>{
     assert.ok(!binary&&lan,'Relay event clients should only subscribe')
     box(data.toString(),'lanIn')
     peer.send(data,{binary:false})
    })
    peer.on('message',(data,binary)=>{
     assert.ok(!binary)
     if(lan)box(data.toString(),'lanOut')
     else{
      check(data)
      const event=JSON.parse(data)
      if(event.type==='message'){
       assert.deepEqual(Object.keys(event).sort(),['body','seq','type'])
       box(event.body,req.socket.encrypted?'wss':'events')
      }else assert.ok(event.type==='ready'||event.type==='changed')
     }
     ws.send(data,{binary:false})
    })
   }))
  })
  return ()=>{for(const close of closeAll)close()}
 }
 async function local(port){
  const proxy=createServer((_,res)=>res.writeHead(404).end())
  const stop=sockets(proxy,'http://127.0.0.1:'+port,{lan:true})
  proxy.listen(0,'127.0.0.1')
  await once(proxy,'listening')
  return {port:proxy.address().port,close(){stop();proxy.close()}}
 }
 return {post,sockets,local,counts}
}
