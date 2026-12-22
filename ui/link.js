// Trust belongs to a public key and a particular pairing. A grant names a local
// folder only on its owner. No message supplies a working directory or a thread.
const linkIPC=(op,fields={})=>invoke('device_link',{req:{op,...fields}})
const network=()=>db.network
const linkNow=()=>Date.now()
const linkNonce=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('')
const linkKey=x=>typeof x==='string'&&/^[a-f0-9]{32}$/.test(x)
const linkId=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)
const linkString=(x,max)=>typeof x==='string'&&x.trim().length>0&&x.length<=max&&!x.includes('\0')
const linkFresh=(at,ms)=>Number.isSafeInteger(at)&&at>linkNow()-ms&&at<=linkNow()+5000
const linkAccess=x=>x==='read'||x==='project'
const findPeer=id=>network()?.peers.find(x=>x.id===id)
const trusted=peer=>peer&&network()?.enabled&&findPeer(peer.id)===peer
const grantFor=(peer,key)=>peer?.grants.find(g=>g.key===key)
const folderFor=id=>db.projects.find(p=>p.id===id)
const remoteBusy=p=>!!(projectBusy(p)||queued(p).length||overlappingProject(p))
const linkConsoleGranted=(g,ssh=false)=>phoneScope(g,'project')&&
 (ssh?g.servers===true&&g.sshTerminal===true:g.terminal===true)
const linkFullFiles=g=>phoneScope(g,'project')&&g.fullFiles===true&&(g.workspace===true||g.servers===true)
const linkPresence=new Map(),linkLeases=new Map()
let linkConfig,linkInvitation,linkCandidate,linkJoining,linkTimer,linkFlight,linkFault='',linkLastPoll=0,linkPulse=0
let linkStreaming=false,linkGeneration=0,linkReconnect,linkMaintenance,linkWake=false,linkBackoff=1000
const sentPhoneEvents=new WeakMap(),pulseGit=new WeakMap(),presenceReplies=new WeakMap()
function resetStream(){
 linkGeneration++;linkWake=false;linkStreaming=false;linkBackoff=1000
 clearTimeout(linkReconnect);clearInterval(linkMaintenance)
}
function watchLink(n){
 // Native drains committed socket frames first. Reconcile from the durable
 // cursor on subscription, reconnect and when the buffer overflows.
 const generation=++linkGeneration
 const active=()=>generation===linkGeneration&&n===network()&&n.enabled
 const disconnected=()=>{
  if(!active())return
  linkGeneration++
  clearInterval(linkMaintenance)
  if(linkStreaming){linkStreaming=false;linkTick()}
  const delay=linkBackoff
  linkBackoff=Math.min(60000,delay*2)
  linkReconnect=setTimeout(()=>{if(n===network()&&n.enabled)watchLink(n)},delay+Math.random()*delay*.2)
 }
 const events=new window.__TAURI__.core.Channel()
 events.onmessage=status=>{
  if(!active())return
  if(status==='offline')return disconnected()
  if(status==='ready'){
   linkStreaming=true;linkBackoff=1000
   clearInterval(linkMaintenance)
   linkMaintenance=setInterval(()=>linkTick(false,true),1000)
  }else if(status!=='changed'||!linkStreaming)return
  // A change can arrive while a poll or its persistence is still in flight.
  // Coalesce a burst, but never drop the final wake-up.
  if(linkFlight)linkWake=true
  else linkTick()
 }
 invoke('watch_link',{events}).catch(disconnected)
}
// A paired phone can keep talking even if an external poll never succeeds.
// Replacing the list closes old sockets. Ignore callbacks from the old list.
const lanSessions=new Map()
const lanHere=peer=>trusted(peer)&&peer.lan===true&&lanSessions.get(peer.id)===peer.session
let lanConfig='[]',lanGeneration=0,lanQueue=Promise.resolve(),lanPulse,lanFault=''
function refreshLan(stop=false){
 const n=network()
 const peers=!stop&&n?.enabled?n.peers.filter(p=>p.lan===true&&phonePeer(p)&&!p.pairing)
  .map(({id,session})=>({id,session})):[]
 const config=JSON.stringify(peers)
 if(config===lanConfig&&!lanFault)return lanQueue
 lanConfig=config;lanFault=''
 const generation=++lanGeneration
 clearInterval(lanPulse);lanSessions.clear()
 const active=()=>generation===lanGeneration
 const failed=()=>{
  if(!active())return
  lanFault='Локальная сеть недоступна. Проверь разрешения и нажми «Обновить». Связь через Relay остаётся доступной.'
  linkRefresh()
 }
 lanQueue=lanQueue.then(async()=>{
  if(!active())return
  const events=new window.__TAURI__.core.Channel()
  events.onmessage=event=>{
   if(!active())return
   if(event?.type==='error')return failed()
   const peer=findPeer(event?.from)
   if(!trusted(peer)||peer.lan!==true||!peers.some(x=>x.id===peer.id&&x.session===peer.session))return
   if(event.type==='message'){
    if(!lanHere(peer)||event.data?.session!==peer.session||!['hello','desk','revoke'].includes(event.data.type))return
    receiveLink(event,true).then(async()=>{
     if(event.data.type==='revoke')await persist()
     if(event.data.type!=='desk')linkRefresh()
    }).catch(linkFailure)
   }else if(event.session===peer.session&&['up','down'].includes(event.type)){
    if(event.type==='up')lanSessions.set(peer.id,peer.session)
    else lanSessions.delete(peer.id)
    linkRefresh()
    publishPresence(peer)
   }
  }
  await invoke('lan_link',{peers,events})
  if(active()&&peers.length)lanPulse=setInterval(()=>{
   for(const peer of n.peers)if(lanHere(peer))publishPresence(peer)
  },12000)
 }).catch(failed)
 return lanQueue
}
function peerHere(peer){
 if(!peer)return false
 const recent=linkPresence.get(peer.id)
 return !!(trusted(peer)&&(lanHere(peer)||!linkFault&&linkFresh(linkLastPoll,40000))&&recent&&linkFresh(recent.at,40000))
}
function linkSend(to,payload){
 return linkIPC('send',{to,data:{...payload,v:1,at:linkNow()}})
}
async function peerSend(peer,payload){
 if(!trusted(peer))throw Error('Это устройство отключено.')
 return linkSend(peer.id,{...payload,session:peer.session})
}
function linkFailure(error){
 linkFault=String(error).slice(0,200)
 linkRefresh()
}
async function linkInit(){
 const config=await linkIPC('info')
 linkConfig=config
 const n=network()
 if(!n?.enabled)return
 if(!config.configured||config.id!==n.id||config.url!==n.url){
  n.enabled=false;for(const peer of [...n.peers])dropPeer(peer);await persist()
  throw Error('Настройки подключения изменились. Подключи компьютеры заново.')
 }
 clearInterval(linkTimer)
 resetStream()
 linkTimer=setInterval(()=>{if(!linkStreaming)linkTick()},3000)
 watchLink(n)
 refreshLan()
 await linkTick()
}
function clearLinkRuntime(){
 refreshLan(true)
 resetStream()
 clearInterval(linkTimer)
 linkPresence.clear();linkLeases.clear()
 linkLastPoll=linkPulse=0
 linkInvitation=linkCandidate=linkJoining=null
 linkFault=''
}
function addPeer(id,session,name){
 const peer={id,session,name,grants:[],projects:[],notes:[]}
 network().peers.push(peer)
 return peer
}
function dropPeer(peer){
 network().peers=network().peers.filter(p=>p!==peer)
 linkPresence.delete(peer.id)
 refreshLan()
 for(const r of network().outgoing)if(r.peer===peer.id&&r.session===peer.session&&!remoteEnded(r)){
  r.state='revoked';delete r.question;linkSnapshots.delete(r);linkedDrafts.delete(r)
 }
 stopLinkedJobs(peer)
}
function stopLinkedJobs(peer,key){
 revokePhone(peer,key)
 for(const p of db.projects)for(const t of p.tasks){
  const r=t.remote,job=live.get(t.id)
  if(!job||!r||r.closed||r.peer!==peer.id||r.session!==peer.session||key&&r.key!==key)continue
  job.cancelling=true;job.status='Доступ отозван, останавливаю…'
  if(job.runId)invoke('stop',{cwd:p.cwd,id:t.id,runId:job.runId}).catch(()=>notice('Проверь остановку задачи '+t.id))
 }
}
function linkGit(value){
 if(value===null)return null
 if(!linkString(value?.branch,250)||!linkString(value?.commit,64)||typeof value.dirty!=='boolean')return undefined
 return {branch:value.branch,commit:value.commit,dirty:value.dirty}
}
const sameGit=(a,b)=>a!==undefined&&b!==undefined&&JSON.stringify(a)===JSON.stringify(b)
const folderGit=async p=>linkGit(await invoke('git_info',{cwd:p.cwd}))
function eventStamp(projects,view){
 return JSON.stringify([view?.id,view?.rev,projects.filter(g=>g.companion).map(g=>[g.key,g.events])])
}
const phoneSending=new WeakSet(),publishingPresence=new WeakSet()
let phoneTimer,progressTimer
function schedulePhoneUpdate(urgent=false,remote=false){
 if(!network()?.enabled)return
 if(remote&&!progressTimer){
  progressTimer=setTimeout(()=>{
   progressTimer=null
   if(network()?.enabled)syncLinkedJobs(network(),false,true).catch(linkFailure)
  },100)
 }
 if(urgent)clearTimeout(phoneTimer)
 if(!phoneTimer||urgent)phoneTimer=setTimeout(()=>{
  phoneTimer=null
  if(network()?.enabled)for(const peer of network().peers)notifyPhone(peer).catch(linkFailure)
 },urgent?0:85)
}
async function notifyPhone(peer){
 if(!peerHere(peer)||!peer.grants.some(g=>g.companion))return
 if(phoneSending.has(peer)){schedulePhoneUpdate();return}
 const stamp=eventStamp(peer.grants.flatMap(g=>{
  const p=g.companion&&folderFor(g.pid)
  return p?[{...g,events:phoneEvents(p)}]:[]
 }),phoneView(peer))
 if(stamp===sentPhoneEvents.get(peer))return
 phoneSending.add(peer)
 try{await heartbeat(peer,true)}finally{phoneSending.delete(peer)}
}
// Git metadata can be slow on a busy repository. Never hold the socket
// reader behind a periodic refresh. Explicit refreshes still await delivery.
async function publishPresence(peer){
 if(publishingPresence.has(peer))return
 publishingPresence.add(peer)
 try{await heartbeat(peer)}catch(e){if(trusted(peer))linkFailure(e)}
 finally{publishingPresence.delete(peer)}
}
async function heartbeat(peer,eventsOnly=false){
 if(!trusted(peer))return
 if(peer.pairing){
  if(!linkFresh(peer.pairing.at,600000)){dropPeer(peer);await persist();return}
  await peerSend(peer,{type:'paired',name:deviceName(),nonce:peer.pairing.nonce})
 }
 const projects=[]
 for(const grant of peer.grants){
  const p=folderFor(grant.pid)
  if(!p)continue
  const git=['iOS','Android'].includes(peer.platform)?null:eventsOnly&&pulseGit.has(grant)?pulseGit.get(grant):await folderGit(p).catch(()=>undefined)
  pulseGit.set(grant,git)
  if(!trusted(peer)||grantFor(peer,grant.key)!==grant)continue
  const terminal=linkConsoleGranted(grant),sshTerminal=linkConsoleGranted(grant,true)
  projects.push({key:grant.key,access:grant.access,name:p.name.slice(0,100),git:git??null,unavailable:git===undefined,busy:remoteBusy(p),progress:grant.progress===true,...(grant.companion?{companion:true,media:true,accessModes:true,
   fullAccess:phoneScope(grant,'full'),terminal,sshTerminal,
   ...(terminal||sshTerminal?{pty:true}:{}),...(linkFullFiles(grant)?{fullFiles:true}:{}),
   forge:grant.forge===true,workspace:grant.workspace===true,servers:grant.servers===true,events:phoneEvents(p)}: {})})
 }
 const lease=linkNonce()
 for(const [key,entry] of linkLeases)if(!linkFresh(entry.at,40000))linkLeases.delete(key)
 linkLeases.set(lease,{at:linkNow(),peer})
 const view=phoneView(peer)
 const message={type:'hello',control:1,lease,projects,name:deviceName(),platform,version:appVersion,ready:account.auth==='chatgpt'&&!!account.models?.length}
 if(['iOS','Android'].includes(peer.platform)){
  message.totalProjects=db.projects.length
  // Preserve every grant if a batch of event summaries would crowd them out.
  if(new TextEncoder().encode(JSON.stringify(message)).length>70000)
   for(const item of projects)delete item.events
 }
 if(view&&new TextEncoder().encode(JSON.stringify([message,view])).length<=74000)message.snapshot=view
 const stamp=eventStamp(projects,view)
 await peerSend(peer,message)
 sentPhoneEvents.set(peer,stamp)
}
function receiveHeartbeat(peer,m,local){
 if(!linkKey(m.lease)||!linkFresh(m.at,40000)||!linkString(m.name,40)||!linkString(m.version,20)||
  !['macOS','Windows','iOS','Android'].includes(m.platform)||!Array.isArray(m.projects)||m.projects.length>32||
  m.at<=(linkPresence.get(peer.id)?.at??0))return
 const projects=[],keys=new Set()
 for(const g of m.projects){
  if(!linkKey(g?.key)||keys.has(g.key)||!linkAccess(g.access)||!linkString(g.name,100)||linkGit(g.git)===undefined)return
  keys.add(g.key)
  const prior=peer.projects.find(x=>x.key===g.key)
  projects.push({key:g.key,access:g.access,name:g.name,git:linkGit(g.git),busy:g.busy!==false,unavailable:g.unavailable!==false,
   progress:g.progress===true,local:prior?.local,draft:prior?.draft||''})
 }
 for(const r of network().outgoing)if(r.peer===peer.id&&r.session===peer.session&&!keys.has(r.key)&&!remoteEnded(r)){
  r.state='revoked';delete r.question;linkSnapshots.delete(r);linkedDrafts.delete(r)
 }
 delete peer.pairing
 peer.control=m.control===1;peer.projects=projects;peer.name=m.name;peer.platform=m.platform;peer.version=m.version;peer.last=m.at;peer.ready=m.ready===true
 linkPresence.set(peer.id,{lease:m.lease,at:m.at,local})
 if(['iOS','Android'].includes(m.platform)&&m.watch!==undefined)watchPhone(peer,m.watch,m.at)
 // Restore fresh leases as soon as the paired phone resumes. Ordinary
 // heartbeats never trigger a reciprocal send.
 if(m.requestPresence===true&&['iOS','Android'].includes(m.platform)){
  // A second foreground transition may belong to a brand new process. It
  // has no leases yet. Coalesce retries without discarding the last wake-up.
  const prior=presenceReplies.get(peer)
  if(prior?.timer)return
  const send=()=>{
   if(!trusted(peer))return
   presenceReplies.set(peer,{at:linkNow()})
   return heartbeat(peer).catch(linkFailure)
  }
  if(!prior||!linkFresh(prior.at,1000))return send()
  prior.timer=setTimeout(send,Math.max(0,prior.at+1000-linkNow()))
 }
}
function jobOrigin(peer,m){
 for(const p of db.projects)for(const t of p.tasks){
  const r=t.remote
  if(r?.peer!==peer.id||r.session!==peer.session)continue
  if(r.request===m.request)return {p,t,r}
  const prior=t.remoteHistory?.find(x=>x.request===m.request)
  if(prior)return {p,t,r:prior}
 }
}
function jobGrant(t,p){
 const r=t.remote,peer=findPeer(r.peer),g=grantFor(peer,r.key)
 if(trusted(peer)&&peer.session===r.session&&g?.pid===p.id&&(g.access==='project'||r.access==='read'))return peer
}
const remoteEnded=r=>['done','error','paused','rejected','revoked'].includes(r.state)
function cleanRemote(p,str){
 return String(str||'').replaceAll(p.cwd,'[проект]').replaceAll(p.cwd.replaceAll('\\','/'),'[проект]')
}
function resultFor(p,t){
 const last=t.messages.at(-1)
 const answer=last?.role==='assistant'?cleanRemote(p,last.text):''
 return {state:t.state,body:t.state==='done'?(answer.length>6500?answer.slice(0,6500).replace(/[\uD800-\uDBFF]$/,'')+'\n… Полный ответ на исполнителе.':answer):
  t.state==='paused'?'Работа прервана. Проверь файлы на исполнителе.':'Сбой на исполнителе. Подробности в локальном журнале.'}
}
function linkedQuestion(p,t){
 const job=live.get(t.id),group=job?.questions.values().next().value
 if(!job?.runId||!group||group.sending)return
 const fields=group.fields.map(q=>({question:cleanRemote(p,q.question),other:!!q.isOther,choices:q.options.map(o=>cleanRemote(p,o.label))}))
 if(new TextEncoder().encode(JSON.stringify(fields)).length>32000||fields.some(q=>!validQuestionField(q)))return
 return {run:job.runId,id:group.key,fields}
}
function validQuestionField(f){
 return linkString(f?.question,4000)&&typeof f.other==='boolean'&&Array.isArray(f.choices)&&f.choices.length<=40&&f.choices.every(x=>linkString(x,1000))
}
function updateRemote(p,t){
 const r=t.remote
 if(!r||r.closed)return
 r.rev=(r.rev||0)+1
 if(remoteEnded(t)){
  r.closed=true
  r.result=resultFor(p,t)
  // Never continue a session if the owner subsequently used this task locally.
  if(r.control&&t.state==='done'&&t.thread){
   r.launch=t.launchId;r.end=t.messages.length
   r.result.canReply=true
  }
 }
}
async function statusToPeer(p,t,r=t.remote){
 const peer=jobGrant(t,p)
 if(!peer)return
 const status=r.result||{state:t.state,question:t.state==='waiting'?linkedQuestion(p,t):undefined}
 await peerSend(peer,{type:'status',key:r.key,request:r.request,rev:r.rev,control:r.control,progress:r.progress,...status}).catch(linkFailure)
}
function notifyRemote(p,t){
 if(t.remote?.closed)return
 updateRemote(p,t)
 persist().then(()=>statusToPeer(p,t)).catch(linkFailure)
}
async function rejectRemote(peer,m,reason){
 const n=network()
 n.declined=n.declined.filter(r=>linkFresh(r.at,3600000))
 const item={request:m.request,key:m.key,session:peer.session,at:linkNow(),reason}
 n.declined.push(item)
 await persist()
 await peerSend(peer,{type:'status',key:m.key,request:m.request,rev:1,state:'rejected',body:reason}).catch(linkFailure)
}
async function remoteRequest(peer,m){
 const existing=jobOrigin(peer,m)
 if(existing){
  if(existing.r.key===m.key)await statusToPeer(existing.p,existing.t,existing.r)
  return
 }
 const declined=network().declined.find(d=>d.session===peer.session&&d.request===m.request)
 if(declined){
  await peerSend(peer,{type:'status',key:declined.key,request:m.request,rev:1,state:'rejected',body:declined.reason}).catch(linkFailure)
  return
 }
 if(m.type==='query'){
  if(linkFresh(m.sent,36000))return
  return rejectRemote(peer,m,'Запрос не найден на исполнителе. Проверь состояние проекта перед новой отправкой.')
 }
 const reject=reason=>rejectRemote(peer,m,reason)
 const lease=linkLeases.get(m.lease)
 const valid=()=>lease?.peer===peer&&linkFresh(lease.at,40000)&&linkFresh(m.at,30000)
 if(!valid())return reject('Истёк срок отправки. Обнови подключение и сверь проект.')
 const grant=grantFor(peer,m.key),p=folderFor(grant?.pid)
 if(!p||!linkAccess(m.access)||m.access==='project'&&grant.access!=='project')return reject('Такой доступ к проекту не разрешён.')
 if(!linkString(m.text,12000)||linkGit(m.git)===undefined)return reject('Проверь запрос и состояние Git.')
 if(remoteBusy(p))return reject('В этой папке уже есть работа. Дождись завершения.')
 let current,info
 try{
  info=await invoke('inspect')
  current=await folderGit(p)
 }catch{return reject('Папка или Codex недоступны на этом компьютере.')}
 if(!trusted(peer))return
 if(info?.auth!=='chatgpt'||!info.models?.length)return reject('На исполнителе нужен вход в Codex через ChatGPT.')
 if(!valid()||grantFor(peer,m.key)!==grant||folderFor(grant.pid)!==p||remoteBusy(p))return reject('Условия запуска изменились. Проверь исполнителя.')
 if(!sameGit(current,linkGit(m.git)))return reject('Состояние Git изменилось. Сравни версии перед новой отправкой.')
 accountSnapshot(info)
 const control=m.control===1
 const remote={peer:peer.id,name:peer.name,session:peer.session,key:m.key,request:m.request,access:m.access,rev:1,
  control,progress:control&&grant.progress===true}
 let t
 if(m.type==='continue'){
  const prior=linkKey(m.parent)&&jobOrigin(peer,{request:m.parent})
  t=prior?.t
  const r=t?.remote
  if(!control||!t||prior.p!==p||prior.r!==r||!r.closed||!r.result?.canReply||r.key!==m.key||jobGrant(t,p)!==peer||
     t.state!=='done'||!t.private||t.pending||t.followups?.length||!t.thread||t.launchId!==r.launch||t.messages.length!==r.end||
     r.access!==m.access||t.access!==m.access||effective(t)!==m.access)
    return reject('Диалог или его разрешения изменились. Проверь задачу на исполнителе.')
  // Preserve earlier delivery receipts, including their original result and
  // revision. An old request, answer or stop can never act on this turn.
  t.remoteHistory??=[];t.remoteHistory.push(r)
  t.remote=remote
 }else{
  t=prospectiveTask(p,m.text,{access:m.access,private:true,remote})
  if(effective(t)!==m.access)return reject('Заверши настройку локального доступа.')
  p.counter++;p.tasks.unshift(t)
 }
 record(t,'Получено от '+peer.name+' · '+accessLabels[m.access])
 // execute takes the folder lock synchronously. Its first durable save precedes
 // the receipt and every call to Codex. Never await the running agent in poll().
 execute(p,t,m.text,'eco').catch(e=>notice(String(e)))
}
async function peerAnswer(peer,m){
 const origin=jobOrigin(peer,m)
 if(!origin)return
 const {p,t}=origin,job=live.get(t.id),group=job?.questions.values().next().value
 if(origin.r!==t.remote||t.remote.closed||jobGrant(t,p)!==peer||m.key!==t.remote.key)return
 if(!group||group.sending||job.cancelling)return statusToPeer(p,t)
 if(job.runId!==m.run||group.key!==m.id||!linkFresh(m.at,60000))return notifyRemote(p,t)
 if(m.decline!==true){
  if(!Array.isArray(m.answers)||m.answers.length!==group.fields.length)return
  const values=group.fields.map((q,i)=>{
   const a=m.answers[i]
   if(Number.isInteger(a)&&a>=0)return q.options[a]?.label
   if((!q.options.length||q.isOther)&&linkString(a,4000))return a.trim()
  })
  if(values.some(v=>!v))return
  group.fields.forEach((q,i)=>{q.value=values[i];q.custom=''})
 }
 await answerQuestion(p,t,m.decline===true)
}
function receiveStatus(peer,m){
 const r=network().outgoing.find(r=>r.peer===peer.id&&r.session===peer.session&&r.key===m.key&&r.request===m.request)
 if(!r||remoteEnded(r)||!Number.isSafeInteger(m.rev)||m.rev<=(r.rev||0)||!['active','waiting','done','error','paused','rejected'].includes(m.state))return
 r.state=m.state;r.rev=m.rev;r.updated=linkNow()
 r.control=m.control===true;r.progress=m.progress===true;r.canReply=m.canReply===true
 if(remoteEnded(r))delete r.stopAt
 if(!r.progress||remoteEnded(r))linkSnapshots.delete(r)
 r.body=typeof m.body==='string'?m.body.slice(0,6800):''
 delete r.question
 const q=m.question
 if(m.state==='waiting'&&linkString(q?.run,100)&&linkString(q?.id,150)&&Array.isArray(q.fields)&&q.fields.length&&q.fields.length<=16&&q.fields.every(validQuestionField)){
  r.question={run:q.run,id:q.id,fields:q.fields.map(({question,other,choices})=>({question,other,choices}))}
 }
 if(!r.question)linkedDrafts.delete(r)
 if(r.state==='waiting'||remoteEnded(r)){
  r.unread=true
  const kind=r.state==='waiting'?'question':r.state==='done'?'done':'error'
  notice(peer.name+' · '+(statuses[r.state]||'Запуск отклонён'))
  if(db.inboxSettings.desktop&&(!db.inboxSettings.questionsOnly||kind==='question'))invoke('desktop_notify',{kind}).catch(()=>{})
 }
}
async function receiveLink({from,data:m},local=false){
 if(!linkId(from)||from===network().id||!m||m.v!==1||!linkFresh(m.at,3600000))return
 const peer=findPeer(from)
 if(linkCandidate&&(!linkInvitation||!linkFresh(linkInvitation.at,600000)))linkCandidate=null
 if(m.type==='join'){
  if(!peer&&!linkCandidate&&linkInvitation?.nonce===m.nonce&&linkKey(m.nonce)&&linkFresh(linkInvitation.at,600000)&&linkString(m.name,40)){
   linkCandidate={id:from,name:m.name,nonce:m.nonce}
   notice('Запрос на подключение · '+m.name)
  }
  return
 }
 if(m.type==='paired'&&!peer&&linkJoining?.id===from&&linkJoining.nonce===m.nonce&&linkFresh(linkJoining.at,600000)&&linkKey(m.session)&&linkString(m.name,40)){
  addPeer(from,m.session,m.name);linkJoining=null;linkPulse=0
  return
 }
 if(!trusted(peer)||peer.session!==m.session)return
 if(m.type==='revoke'){dropPeer(peer);return}
 if(m.type==='hello')return receiveHeartbeat(peer,m,local)
 if(peer.pairing||!linkKey(m.key))return
 if(m.type==='note')return linkNoteReceive(peer,m)
 if(!linkKey(m.request))return
 if(m.type==='desk'){
  if(['repos','files','diff','pulls','merge','wsList','wsServers','wsRead','wsSave','mediaRead','mediaUpload','ptyRead'].includes(m.action)){
   companionRequest(peer,m).catch(linkFailure)
   return
  }
  return companionRequest(peer,m)
 }
 if(m.type==='stop')return stopFromPeer(peer,m)
 if(m.type==='progress')return receiveProgress(peer,m)
 if(m.type==='start'||m.type==='continue'||m.type==='query')return remoteRequest(peer,m)
 if(m.type==='answer')return peerAnswer(peer,m)
 if(m.type==='status')return receiveStatus(peer,m)
}
async function linkPoll(force,maintenance){
 const n=network()
 if(!n?.enabled||linkConfig?.id!==n.id)return
 // The maintenance clock is local. A quiet socket only needs an occasional
 // consistency check. Presence and permission leases remain independent.
 const check=!maintenance||linkFault||!linkFresh(linkLastPoll,30000)
 if(check){
  const page=await linkIPC('poll',{after:n.cursor})
  if(n!==network()||!n.enabled)return
  linkLastPoll=linkNow();linkFault=''
  if(page.cursor>n.cursor){
   for(const envelope of page.messages){
    if(n!==network()||!n.enabled)return
    if(envelope.seq>n.cursor)await receiveLink(envelope)
   }
   if(n!==network()||!n.enabled)return
   const last=n.cursor
   n.cursor=page.cursor
   try{await persist()}catch(e){n.cursor=last;throw e}
   // Sequence IDs are global and boxes can fail to decrypt. A delta smaller
   // than a page proves there are no more pages; a larger gap is harmless.
   if(page.more!==false&&page.cursor-last>=16)linkWake=true
  }
 }
 if(force||maintenance||!linkStreaming)await syncLinkedJobs(n,force)
 if(force||linkNow()-linkPulse>=15000){
  linkPulse=linkNow()
  if(maintenance&&!force&&linkStreaming){
   for(const peer of n.peers)publishPresence(peer)
  }else await Promise.all(n.peers.map(p=>heartbeat(p).catch(linkFailure)))
  for(const r of n.outgoing){
   const peer=findPeer(r.peer)
   if(!remoteEnded(r)&&peerHere(peer)&&peer.session===r.session&&(force||!linkFresh(r.queried,45000))){
    r.queried=linkNow()
    await peerSend(peer,{type:'query',request:r.request,key:r.key,sent:r.at}).catch(linkFailure)
   }
  }
 }else if(maintenance||!linkStreaming){
  for(const peer of n.peers)notifyPhone(peer).catch(linkFailure)
 }
 if(check)linkRefresh()
}
function resumeLink(){
 if(network()?.enabled&&!document.hidden&&!linkFresh(linkLastPoll,3000))linkTick()
}
globalThis.addEventListener?.('pageshow',resumeLink)
globalThis.document?.addEventListener?.('visibilitychange',resumeLink)
function linkTick(force=false,maintenance=false){
 if(linkFlight)return force?linkFlight.then(()=>linkTick(true)):linkFlight
 return linkFlight=linkPoll(force,maintenance).catch(linkFailure).finally(()=>{
  linkFlight=null
  if(linkWake){linkWake=false;linkTick()}
 })
}

// A stop refers to exactly one issued request. Keep trying until its terminal
// receipt arrives, even if a relay acknowledgement was lost, for up to a minute.
const stopPending=r=>!remoteEnded(r)&&linkFresh(r.stopAt,60000)
async function requestStop(peer,r){
 if(!trusted(peer)||peer.session!==r.session||!r.control||!stopPending(r))return
 await peerSend(peer,{type:'stop',key:r.key,request:r.request,sent:r.stopAt}).catch(linkFailure)
}
async function stopFromPeer(peer,m){
 const origin=jobOrigin(peer,m)
 if(!origin||!linkFresh(m.sent,60000)||!linkFresh(m.at,60000))return
 const {p,t,r}=origin
 if(!r.control||m.key!==r.key||jobGrant(t,p)!==peer)return
 if(r!==t.remote||r.closed)return statusToPeer(p,t,r)
 try{await stopTask(p,t)}
 catch{notice('Не удалось остановить задачу '+t.id+'. Повторю после следующего запроса.')}
}

// Progress is transient and opt-in per project. No raw channels, command
// arguments, output, local logs, thread IDs or approval prompts are forwarded.
const linkSnapshots=new WeakMap(),sentSnapshots=new WeakMap()
function progressText(p,text,max){
 if(typeof text!=='string'||!text.trim()||text.length>16000)return ''
 if(/(?:^|[\s"'(=])(?:\/|\.\.\/)|\\|\x60\x60\x60|diff --git|\.env\b|\b(?:token|secret|password|credential|токен|секрет|пароль)\b/i.test(text))return ''
 // Check the whole source before clipping a partial reply.
 if(!linkTextSafe(text,p)||/\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA)|(?:пароль|токен|секрет)/i.test(text))return ''
 return text.slice(0,max).replace(/[\uD800-\uDBFF]$/,'')
}
function progressPath(path){
 return typeof path==='string'&&path.length<=180&&/^[\p{L}\p{N}_. /-]+$/u.test(path)&&
  !path.split('/').some(s=>!s||s.startsWith('.')||s.trim()!==s)&&linkTextSafe(path,{})&&
  !/(?:token|secret|password|credential|passwd|id_rsa|id_ed25519|id_ecdsa|auth\.json|\.(?:pem|key|p12|pfx)$)/i.test(path)
}
function progressSnapshot(p,t,job){
 const feed=liveFeeds.get(t)
 if(feed?.job!==job||!job.runId)return
 const plan=(feed.plan||[]).slice(0,12).flatMap(item=>{
  const step=progressText(p,item.step,140)
  return step?[{step,status:item.status}]:[]
 })
 const rows=feed.rows.filter(row=>row.run===job.runId).slice(-10).map(row=>({
  type:row.type,state:row.state,operation:['read','write','search'].includes(row.operation)?row.operation:undefined,
  text:row.type==='comment'?progressText(p,row.text,420):undefined,
  files:row.files?.filter(progressPath).slice(0,3)
 })).filter(row=>row.type!=='comment'||row.text)
 const partial=progressText(p,job.partial,16000)
 return {model:progressText(p,job.model,80),role:job.agentRole,plan,rows,
  partial:partial.length<=1000?partial:'…'+partial.slice(-999).replace(/^[\uDC00-\uDFFF]/,'')}
}
function receiveProgress(peer,m){
 const r=network().outgoing.find(r=>r.peer===peer.id&&r.session===peer.session&&r.key===m.key&&r.request===m.request)
 const s=m.snapshot
 if(!r?.progress||remoteEnded(r)||!linkFresh(m.at,60000)||!s||!linkString(s.model,80)||
    !Array.isArray(s.plan)||!Array.isArray(s.rows)||s.plan.length>12||s.rows.length>10||
    m.at<=(linkSnapshots.get(r)?.at||0))return
 const plan=s.plan.filter(i=>linkString(i?.step,140)&&['completed','inProgress','pending'].includes(i.status))
 const rows=s.rows.filter(i=>i&&typeof i.type==='string'&&typeof i.state==='string'&&Object.hasOwn(liveTypes,i.type)&&Object.hasOwn(liveStates,i.state))
 if(rows.length!==s.rows.length||plan.length!==s.plan.length)return
 linkSnapshots.set(r,{at:m.at,model:s.model,role:typeof s.role==='string'?s.role:'work',plan,partial:linkString(s.partial,1000)?s.partial:'',
  rows:rows.map(i=>({type:i.type,state:i.state,operation:typeof i.operation==='string'?i.operation:'',text:linkString(i.text,420)?i.text:'',
   files:Array.isArray(i.files)?i.files.filter(progressPath).slice(0,3):[]}))})
}
const sendingProgress=new WeakSet()
async function syncLinkedJobs(n,force,progressOnly=false){
 if(!progressOnly)for(const r of n.outgoing)if(stopPending(r))await requestStop(findPeer(r.peer),r)
 if(!live.size)return
 for(const p of db.projects)for(const t of p.tasks){
  const r=t.remote,job=live.get(t.id)
  if(!job||!r?.progress||r.closed||job.cancelling)continue
  const peer=jobGrant(t,p)
  if(!peer||grantFor(peer,r.key)?.progress!==true)continue
  if(sendingProgress.has(r)){
   if(progressOnly)schedulePhoneUpdate(false,true)
   continue
  }
  const snapshot=progressSnapshot(p,t,job)
  if(!snapshot)continue
  const encoded=JSON.stringify(snapshot),prior=sentSnapshots.get(r)
  if(!force&&encoded===prior?.encoded&&linkFresh(prior.at,30000))continue
  sendingProgress.add(r)
  try{
   await peerSend(peer,{type:'progress',key:r.key,request:r.request,snapshot})
   sentSnapshots.set(r,{encoded,at:linkNow()})
  }catch(e){linkFailure(e)}finally{sendingProgress.delete(r)}
 }
}
