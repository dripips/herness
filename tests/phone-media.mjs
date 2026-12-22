import assert from 'node:assert/strict'
import {webcrypto} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const generated='1'.repeat(64),thumbnail='2'.repeat(64),staged='3'.repeat(32)
const reply={role:'assistant',text:'Готово [Открыть](/mock/generated_images/thread/art.png)',generated:[{id:generated}]}
const t={id:'CHAT-1',access:'project',messages:[{role:'user',text:'Фото',files:[{kind:'image',name:'old.png'}]},reply]}
const other={id:'CHAT-2',access:'read',messages:[]}
const p={id:'p',cwd:'/mock',tasks:[t,other],counter:2}
const grant={key:'4'.repeat(32),pid:p.id,access:'project',companion:true}
const peer={id:'phone',session:'paired',grants:[grant]}
const db={projects:[p],network:{enabled:true,peers:[peer]}}
const live=new Map(),pendingFiles=new WeakMap(),calls=[],runs=[],timers=new Set()
const noop=()=>{},dom={addEventListener:noop}
let valid=true
async function invoke(command,params){
 calls.push({command,params:structuredClone(params)})
 if(command==='discard_attachment')return
 if(command==='paste_attachment'){
  const {name,base64}=params,bytes=Buffer.from(base64,'base64')
  const base={name,id:staged,size:bytes.length}
  if(name.endsWith('.png'))return {...base,kind:'image',preview:'data:image/png;base64,xyz'}
  return {...base,kind:'text',text:bytes.toString()}
 }
 assert.equal(params.cwd,p.cwd)
 assert.equal(params.task,t.id)
 if(command==='phone_preview'){
  assert.equal(params.id,staged)
  return thumbnail
 }
 assert.equal(command,'phone_image')
 assert([generated,thumbnail].includes(params.id))
 return {data:'YWJj',next:params.offset+3,total:3,mime:'image/png'}
}
const scripts=['link','routing','direct','generated','attachments','phone-media','phone-terminal','companion']
 .map(f=>readFileSync(new URL('../ui/'+f+'.js',import.meta.url),'utf8'))
const {phoneAction,phoneVersion,savePhonePreviews,revokePhone,directInput}=runInNewContext(
 scripts.join('\n;\n')+'\n;({phoneAction,phoneVersion,savePhonePreviews,revokePhone,directInput})',{
  db,live,pendingFiles,invoke,window:dom,document:dom,IntersectionObserver:class{},crypto:webcrypto,
  TextEncoder,atob,btoa,setTimeout:fn=>{timers.add(fn);return fn},clearTimeout:fn=>timers.delete(fn),setInterval:noop,
  liveFeeds:new Map(),full:new Set(),displayState:()=> 'done',runAccess:t=>t.access,checkFailed:()=>false,
  computerRun:()=>false,projectBusy:()=>!!live.size,queued:()=>[],overlappingProject:()=>false,modelTitle:id=>id,
  account:{auth:'chatgpt',models:['vision']},accessLabels:{project:'Рабочая папка'},record:noop,render:noop,
  hasFollowups:t=>!!t.followups?.length,persist:async()=>{},execute:async(...args)=>runs.push(args),notice:noop,
  prospectiveTask:(_p,title,fields)=>({id:'CHAT-3',messages:[],title,...fields})
 })
const request=async(action,params,g=grant)=>structuredClone(await phoneAction(p,g,peer,{action,params,request:'5'.repeat(32)},()=>valid))
const chat=()=>request('chat',{task:t.id})
const first=await chat()
const [legacy,art]=first.messages.map(m=>m.media[0])
assert.equal(legacy.type,'file')
assert.equal(legacy.id,'')
assert.equal(art.type,'image')
assert.match(art.id,/^[a-f0-9]{32}$/)
assert.equal(art.id,(await chat()).messages[1].media[0].id)
assert(!JSON.stringify(first).includes(generated))
assert(!JSON.stringify(first).includes('generated_images'))
const read={task:t.id,id:art.id,offset:0}
for(const bad of [{task:other.id},{id:generated},{id:staged},{id:'../test'},{offset:-1},{offset:1.5}]){
 await assert.rejects(request('mediaRead',{...read,...bad}))
}
await assert.rejects(request('mediaRead',read,{...grant}))
assert.equal(calls.length,0)
assert.equal((await request('mediaRead',{...read,preview:true,path:'/ignored'})).data,'YWJj')
assert.deepEqual(calls.at(-1).params,{cwd:p.cwd,task:t.id,id:generated,preview:true,offset:0})
await request('mediaRead',read)
assert.equal(calls.at(-1).params.preview,false)
reply.generated=[]
await assert.rejects(request('mediaRead',read))
reply.generated=[{id:generated}]
t.private=true
await assert.rejects(request('chat',{task:t.id}))
t.private=false

const bytes=Buffer.alloc(45*1024+1,47)
const part={task:t.id,upload:'a'.repeat(32),name:'screen.png',offset:0,size:bytes.length,data:bytes.subarray(0,-1).toString('base64')}
const last={...part,offset:bytes.length-1,data:bytes.subarray(-1).toString('base64')}
const upload=params=>request('mediaUpload',params)
for(const bad of [{name:'../secret'},{data:'AB$='},{data:'a'.repeat(61444)},{size:10485761},{size:1},{offset:3},{task:'unknown'}]){
 await assert.rejects(upload({...part,...bad}))
}
assert.equal((await upload(part)).next,45*1024)
assert.equal((await upload(part)).next,45*1024)
await assert.rejects(request('mediaUpload',last,{...grant}))
await assert.rejects(upload({...last,task:other.id}))
const send={task:t.id,version:phoneVersion(t),mode:'direct',text:'',attachments:[part.upload]}
await assert.rejects(request('send',send))
assert.equal((await upload(last)).complete,true)
assert.equal((await upload(last)).complete,true)
assert.equal(calls.filter(c=>c.command==='paste_attachment').length,1)
assert.equal(calls.at(-1).params.base64,bytes.toString('base64'))
await assert.rejects(request('send',{...send,attachments:[part.upload,part.upload]}))
await assert.rejects(request('send',{...send,task:other.id,version:phoneVersion(other)}))
await assert.rejects(request('send',send,{...grant}))
assert.equal((await request('send',send)).id,t.id)
assert.equal(runs.length,1)
assert(runs[0][2].includes('вложения'))
assert.equal(directInput(runs[0][5],runs[0][2]).images[0],staged)
await assert.rejects(request('send',send))

const receipt={role:'user',text:'Снимок',files:[{name:'screen.png',kind:'image'}]}
t.messages.push(receipt)
await savePhonePreviews(p,t,receipt,runs[0][6])
assert(!JSON.stringify(receipt).includes(staged))
assert(!JSON.stringify(receipt).includes('base64'))
t.messages=structuredClone(t.messages)
const image=(await chat()).messages.at(-1).media[0]
assert(image.previewOnly)
assert(!JSON.stringify(image).includes(thumbnail))
await request('mediaRead',{...read,id:image.id})
assert.equal(calls.at(-1).params.preview,true)
assert.equal(calls.at(-1).params.id,thumbnail)

const note=(id,text,task=t.id)=>({task,upload:id.repeat(32),name:'readme.txt',offset:0,size:Buffer.byteLength(text),data:Buffer.from(text).toString('base64')})
await assert.rejects(upload(note('b','password=fixture')))
const file=note('c','Данные вложения')
await upload(file)
live.set(t.id,{questions:new Map()})
assert.equal((await request('send',{...send,version:phoneVersion(t),attachments:[file.upload]})).queued,true)
const q=t.followups[0]
assert.equal(pendingFiles.get(q)[0].text,'Данные вложения')
assert(!JSON.stringify(q).includes('Данные вложения'))
live.clear()
const fresh=note('d','Текст',null)
await upload(fresh)
assert.equal((await request('send',{...send,task:null,attachments:[fresh.upload]})).id,'CHAT-3')
const expired=note('e','Текст',null)
await upload(expired)
await upload({...expired,upload:'f'.repeat(32),name:'screen.png'})
assert.equal(calls.filter(c=>c.command==='discard_attachment').length,0)
revokePhone(peer)
assert.equal(calls.filter(c=>c.command==='discard_attachment').length,1)
assert.deepEqual(calls.at(-1).params,{id:staged})
await assert.rejects(request('send',{...send,task:null,attachments:[expired.upload]}))
valid=false
await assert.rejects(upload(expired))
console.log('Phone media: scoped gallery, previews, chunk retries, uploads, direct run, queue and revocation passed')
