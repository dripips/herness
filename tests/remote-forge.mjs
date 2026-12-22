import assert from 'node:assert/strict'
import {webcrypto} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const p={cwd:'/mock/ParcelLab'},peer={session:'paired'},g={companion:true,forge:true,access:'read',key:'test'}
const repo='web/orders',sha='a'.repeat(40),branch='fix/tax',target='stable'
const revision={repo,branch,sha}
const origin='gitlab.example.test/acme/web/orders'
const calls=[]
let busy=false,valid=true,changed=false,revoke=false,fail=false,now=Date.now()
let diff='@@ -1 +1 @@\n-previous\n+updated'
const row={scope:'branch',path:'src/fee.dart',status:'M'}
let files=[row,...['.env','api.key','file.p12','secret.json','auth.json','../parent','private/data.sql','id_rsa','src/.ssh/config','a.db'].map(path=>({...row,path}))]
async function invoke(cmd,data){
 calls.push({cmd,data:structuredClone(data)})
 assert.equal(data.cwd,p.cwd)
 if(cmd==='change_repos')return {repos:['.',repo,'../parent','.hidden','secret/config']}
 if(cmd==='change_list')return {branch,commit:sha,base:'origin/stable',files}
 if(cmd==='change_file'){
  if(fail)throw Error('Local path /mock/ParcelLab should never be forwarded')
  return {diff,content:'Entire file must never leave the desktop'}
 }
 assert.equal(cmd,'forge')
 if(data.request.action==='list'){
  if(revoke)valid=false
  return {origin,projectId:7,kind:'MR',published:sha,items:[
    {number:53,title:'Fix tax',sha,target:changed?'new':target,draft:false},
    {number:54,title:'password=fixture',sha,target,draft:true}]}
 }
 assert.equal(data.request.action,'merge')
 return {merged:true}
}
const scripts=['link','link-notes','remote-forge','companion'].map(f=>readFileSync(new URL('../ui/'+f+'.js',import.meta.url),'utf8'))
const action=runInNewContext(scripts.join('\n;\n')+'\n;phoneAction',{
 invoke,TextEncoder,crypto:webcrypto,Date:{now:()=>now},projectBusy:()=>busy,queued:()=>[],overlappingProject:()=>false
})
const request=async(name,params={},device=peer)=>structuredClone(await action(p,g,device,{action:name,params},()=>valid))
const writes=()=>calls.filter(x=>x.data.request?.action==='merge')
const pulls=()=>request('pulls',revision)
const approval=async()=>{
 const result=await pulls()
 return {...revision,origin,kind:'MR',projectId:7,target,number:53,confirmed:true,approval:result.items[0].approval}
}
assert.deepEqual((await request('repos')).repos,['.',repo])
assert.deepEqual((await request('files',{repo,branchMode:true})).files,[row])
assert.equal(calls.at(-1).data.branch,true)
const file={...revision,...row}
assert.deepEqual(await request('diff',file),{diff,truncated:false})
for(const bad of [{path:'.env'},{path:'../private'},{repo:'../parent'},{path:'other.dart'},{sha:'b'.repeat(40)}]){
 await assert.rejects(request('diff',{...file,...bad}))
}
assert.equal(calls.filter(x=>x.cmd==='change_file').length,1)
fail=true
await assert.rejects(request('diff',file),error=>!String(error).includes(p.cwd))
fail=false
diff='+Проверка\n'.repeat(12000)
const patch=await request('diff',file)
assert(patch.truncated && Buffer.byteLength(JSON.stringify(patch))<=42000)
diff+='\n+password=fixture'
await assert.rejects(request('diff',file))
files=Array.from({length:1000},(_,i)=>({...row,path:'src/модуль-'+i+'.dart'}))
const huge=await request('files',{repo})
assert(huge.truncated && Buffer.byteLength(JSON.stringify(huge))<=42000)
const readonly=await pulls()
assert(!readonly.items.some(x=>x.approval))
assert(!JSON.stringify(readonly).includes('fixture'))
await assert.rejects(request('merge',revision))
g.access='project'
g.forge=false
await assert.rejects(pulls())
g.forge=true
g.companion=false
await assert.rejects(pulls())
g.companion=true
const first=await approval()
assert.match(first.approval,/^[a-f0-9]{32}$/)
await assert.rejects(request('merge',first,{session:'other'}))
await assert.rejects(request('merge',{...first,confirmed:false}))
busy=true
await assert.rejects(request('merge',first))
busy=false
for(const wrong of [{target:'other'},{sha:'2'.repeat(40)},{branch:'other'},{repo:'.'},{number:33},{projectId:1},{kind:'PR'},{origin:'example.test/b/c'}]){
 await assert.rejects(request('merge',{...await approval(),...wrong}))
}
const old=await approval()
now+=181000
await assert.rejects(request('merge',old))
const stale=await approval()
changed=true
await assert.rejects(request('merge',stale))
changed=false
const revokeMidflight=await approval()
revoke=true
await assert.rejects(request('merge',revokeMidflight))
valid=true
revoke=false
assert.equal(writes().length,0)
const accepted=await approval()
const results=await Promise.allSettled([request('merge',accepted),request('merge',accepted)])
assert.equal(results.filter(x=>x.status==='fulfilled').length,1)
assert.equal(writes().length,1)
assert.deepEqual(writes()[0].data.request,{action:'merge',origin,projectId:7,branch,sha,target,number:53,confirmed:true})
await assert.rejects(request('merge',accepted))
console.log('Remote Git passed · scope, redaction, bytes, revocation, stale targets and single-use confirmation')
