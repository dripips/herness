// Separate capability from the legacy remote-job channel. A phone may select
// a scope within a paired desktop grant, never a path, session or native tool.
const phoneTask=(p,id)=>p.tasks.find(t=>t.id===id&&!t.private&&!t.portable&&!t.remote)
// The public revision also drives refreshes for clients without a subscription.
const phoneRevisions=new WeakMap()
function phoneRevision(t){
 const job=live.get(t.id),feed=liveFeeds.get(t)
 const stamp=JSON.stringify([phoneVersion(t),t.title,displayState(t),runAccess(t),!!job?.control,job?.model,job?.runId,job?.status,job?.partial?.length,job?.partial?.slice(-256),
  job?.questions.size,job?.cancelling,feed?.serial,feed?.plan,phoneMediaChanges.get(t),
  feed?.rows.slice(-18).map(r=>[r.state,r.text?.slice(0,220),r.files?.slice(0,2)])])
 const old=phoneRevisions.get(t)
 if(old?.stamp===stamp)return old.sync
 const sync=(old?.sync||0)+1
 phoneRevisions.set(t,{stamp,sync})
 return sync
}
function phoneEvents(p){
 const list=p.tasks.filter(t=>!t.private&&!t.portable&&!t.remote)
 return list.sort((a,b)=>Number(live.has(b.id))-Number(live.has(a.id))||(b.messages.at(-1)?.at||0)-(a.messages.at(-1)?.at||0))
  .slice(0,8).map(t=>({id:t.id,state:displayState(t),rev:t.messages.length,sync:phoneRevision(t)}))
}
function phoneScope(g,access){
 return g?.companion===true&&linkAccess(g.access)&&(access==='read'||
  g.access==='project'&&(access==='project'||access==='full'&&g.fullAccess===true))
}
function phoneAllowed(p,t,g){
 return !t.private&&!t.portable&&!t.remote&&!live.get(t.id)?.control&&phoneScope(g,runAccess(t))
}
function phoneCanSend(t){
 const current=live.get(t?.id)
 // A desktop full grant awaiting manual submission belongs to its local draft.
 return !computerRun()&&!current?.cancelling&&!t?.pending&&t?.team?.state!=='paused'&&
  (!!current||!full.has(t?.id))&&(t?.followups?.length||0)<10
}
function phoneText(p,text,max=1600){
 return cleanRemote(p,String(text||'')).replace(/(?:sk-|glpat-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[\w-]{8,}/gi,'[скрыто]')
  .replace(/(?:password|bearer|authorization|(?:access[_-]?)?token|api[_-]?key|пароль|токен|secret)\s*['":=\s]+\S+/gi,'[скрыто]')
  .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:[\\/]Users[\\/])[^ \n"']+/g,'[путь]').slice(0,max).replace(/[\uD800-\uDBFF]$/,'')
}
function phoneVersion(t){
 return [t.launchId||'-',t.messages.length,t.followups?.length||0,t.pending?.seq||0].join('.')
}
function phoneCard(p,t,g){
 const job=live.get(t.id)
 return {id:t.id,title:phoneText(p,t.title,100),state:displayState(t),access:runAccess(t),version:phoneVersion(t),
  current:phoneText(p,job?.status||(checkFailed(t)?'Ошибка проверки':''),120),model:job?.model||t.last?.id||'',questions:!!job?.questions.size,
  queue:(t.followups?.length||0)+(t.pending?1:0),control:phoneAllowed(p,t,g),canSend:phoneCanSend(t),last:t.messages.at(-1)?.time||''}
}
function phoneTimeline(p,t,g,params){
 const job=live.get(t.id),feed=liveFeeds.get(t)
 const end=Number.isSafeInteger(params.before)?Math.max(0,Math.min(t.messages.length,params.before)):t.messages.length
 const messages=[]
 let before=end
 for(;before>0&&messages.length<18;before--){
  const m=t.messages[before-1]
  const text=m.role==='assistant'&&m.text?generatedText(m):m.text
  const row={index:before-1,role:m.role,model:m.model,step:m.checkWarning?checkWarningText:m.step,text:phoneText(p,text,4500),time:m.time,review:!!m.review}
  const media=phoneMedia(p,t,g,m)
  if(media.length)row.media=media
  if(messages.length&&JSON.stringify([row,...messages]).length>11500)break
  messages.unshift(row)
 }
 const detail=(row)=>{
  const data=liveInspections.get(row)?.data
  if(!data)return ''
  if(row.type==='command')return progressText(p,data.command,400)
  return [...(data.queries||[]).map(q=>progressText(p,q,180)),...(data.urls||[]).map(inspectionAddress)].filter(Boolean).join('\n').slice(0,440)
 }
 const steps=t.team?.steps?.map(s=>({title:phoneText(p,s.title,120),state:s.checkWarning?'error':s.state,model:s.model}))||[]
 const active=feed&&(!job||feed.job===job)
 const rows=active?feed.rows.slice(-18).map(r=>({type:r.type,text:phoneText(p,r.text,220),detail:detail(r),state:r.state,
  files:r.files?.filter(progressPath).slice(0,2)})):[]
 const question=phoneAllowed(p,t,g)&&job&&!job.cancelling?linkedQuestion(p,t):undefined
 // Redact before taking a tail so a credential can't cross the cut.
 const partial=phoneText(p,job?.partial,Infinity)
 const response={task:phoneCard(p,t,g),settings:phoneSettings(p),messages,before,rows,steps,question,run:job?.runId||'',partial:partial.length<=4000?partial:'…'+partial.slice(-3999).replace(/^[\uDC00-\uDFFF]/,''),
  plan:job?progressSnapshot(p,t,job)?.plan||[]:[],error:t.error?'Задача прервана. Проверь журнал на компьютере.':''}
 const large=()=>new TextEncoder().encode(JSON.stringify(response)).length>56000
 while(large()&&rows.length)rows.shift()
 while(large()&&messages.length>1){messages.shift();response.before++}
 return response
}
function phoneCards(p,g,offset=0){
 const list=p.tasks.filter(t=>!t.private&&!t.portable&&!t.remote)
 return {tasks:list.slice(offset,offset+30).map(t=>phoneCard(p,t,g)),total:list.length,busy:remoteBusy(p),settings:phoneSettings(p)}
}
// One foreground view per paired phone. Never persist its contents. A lease
// renewal can restore a view after sleep but cannot grant access to a folder.
const phoneWatches=new WeakMap(),watchTimes=new WeakMap()
function watchPhone(peer,w,at){
 const prior=phoneWatches.get(peer)
 if(watchTimes.get(peer)>at)return
 watchTimes.set(peer,at)
 if(w===null){phoneWatches.delete(peer);return}
 if(!linkKey(w?.id)||!linkKey(w.key)||!(w.task===null||linkString(w.task,150)))return
 const g=grantFor(peer,w.key),p=g?.companion&&folderFor(g.pid)
 if(!p||w.task!==null&&!phoneTask(p,w.task))return
 if(prior&&prior.id===w.id&&prior.key===w.key&&prior.task===w.task&&prior.session===peer.session){
  prior.at=at
 }else phoneWatches.set(peer,{id:w.id,key:w.key,session:peer.session,task:w.task,at})
}
function phoneView(peer){
 const w=phoneWatches.get(peer)
 if(!w)return
 if(w.session!==peer.session||!linkFresh(w.at,40000)){phoneWatches.delete(peer);return}
 const g=grantFor(peer,w.key),p=g?.companion&&folderFor(g.pid)
 const t=p&&w.task!==null&&phoneTask(p,w.task)
 if(!p||w.task!==null&&!t){phoneWatches.delete(peer);return}
 const cards=t?null:phoneCards(p,g)
 const stamp=JSON.stringify([g.access,g.fullAccess,limitVersion,t?phoneRevision(t):cards])
 if(stamp!==w.stamp||w.grant!==g){
  w.grant=g
  w.stamp=stamp
  w.view={id:w.id,key:w.key,rev:Math.max(linkNow(),(w.view?.rev||0)+1),data:t?phoneTimeline(p,t,g,{}):cards}
 }
 return w.view
}
function phoneGrant(p,t,proof){
 const peer=findPeer(proof?.peer),g=grantFor(peer,proof?.key)
 return trusted(peer)&&peer.session===proof.session&&g?.pid===p.id&&linkKey(proof.request)&&
  phoneScope(g,proof.access)&&(proof.access!=='full'||proof.confirmFull===true)&&
  !t.private&&!t.portable&&!t.remote&&!live.get(t.id)?.control
}
function revokePhone(peer,key,fullOnly=false){
 if(!fullOnly){releasePhoneUploads(peer,key);releasePhoneTerminals(peer,key)}
 if(!fullOnly&&(!key||phoneWatches.get(peer)?.key===key))phoneWatches.delete(peer)
 const match=proof=>proof&&proof.peer===peer.id&&proof.session===peer.session&&(!key||proof.key===key)&&(!fullOnly||proof.access==='full')
 for(const p of db.projects)for(const t of p.tasks){
  const job=live.get(t.id)
  if(match(job?.device))stopTask(p,t).catch(()=>notice('Проверь остановку '+t.id))
  if(match(t.pending?.device)){delete t.pending;t.state='paused'}
  if(t.followups?.some(q=>match(q.device)))t.followups=t.followups.filter(q=>!match(q.device))
 }
}
async function phoneAction(p,g,peer,m,valid){
 const params=m.params||{},action=m.action
 if(['ptyOpen','ptyRead','ptyWrite','ptyResize','ptyStop'].includes(action))return companionPty(p,g,peer,m,valid)
 if(['termStart','termRead','termStop'].includes(action))return companionTerminal(p,g,peer,m,valid)
 if(['wsServers','wsList','wsRead','wsSave'].includes(action))return companionWorkspace(p,g,peer,m,valid)
 if(['repos','files','diff','pulls','merge'].includes(action)){
  if(!g.forge||action==='merge'&&g.access!=='project')throw Error('Для Git нет разрешения.')
  return companionForge(p,g,peer,m,valid)
 }
 if(action==='tasks'){
  return phoneCards(p,g,Number.isSafeInteger(params.offset)&&params.offset>=0?params.offset:0)
 }
 let t=phoneTask(p,params.task)
 if(!t&&!(['send','mediaUpload'].includes(action)&&params.task==null))throw Error('Эта задача не доступна на телефоне.')
 if(action==='taskInfo'){
  const history=await invoke('agent_history',{cwd:p.cwd,task:t.id,run:null,offset:0})
  if(!valid()||phoneTask(p,t.id)!==t)throw Error('Доступ к задаче изменился.')
  // Bound the summary and keep raw inspection payloads and private notes local.
  const runs=history.items.filter(x=>x.task===t.id).slice(0,20).map(x=>({
   model:phoneText(p,x.model,80),role:agentRoles[x.role]||'Агент',state:x.state,at:x.started,
   count:x.count,files:x.files,errors:x.errors,effort:phoneText(p,x.effort,20)
  }))
  return {runs,memory:memoryEnabled(p,t),graph:graphLabel(p),
   skills:(t.last?.skills||[]).slice(0,20).map(x=>phoneText(p,x,80)),
   log:(t.log||[]).slice(-20).reverse().map(x=>({time:phoneText(p,x.time,36),text:phoneText(p,x.text,170)}))}
 }
 if(action==='chat'){
  importPictures(p,t)
  return phoneTimeline(p,t,g,params)
 }
 if(action==='mediaRead')return phoneImage(p,t,g,params,valid)
 if(action==='mediaUpload')return uploadPhoneMedia(p,t,g,peer,params,valid)
 const current=t&&live.get(t.id)
 // A queued message has its own scope. It cannot change or answer the
 // running turn. Older clients that omit access retain their existing scope.
 if(t&&(action!=='send'||params.access===undefined)&&!phoneAllowed(p,t,g))throw Error('Для этого запуска требуется управление на компьютере.')
 if(action==='send'){
  const {files,consume}=phoneAttachments(g,t,params.attachments)
  const text=files.length&&typeof params.text==='string'&&!params.text.trim()?'Изучи вложения и кратко опиши, что в них важно.':params.text
  if(!linkString(text,12000)||!['auto','eco','direct','deep'].includes(params.mode)||account.auth!=='chatgpt'||!account.models?.length)throw Error('Проверь сообщение и вход в Codex.')
  if(t&&params.version!==phoneVersion(t))throw Error('Диалог изменился. Обнови чат.')
  const delayed=projectBusy(p)||queued(p).length>0
  if(!current&&delayed&&params.access===undefined)throw Error('Проект занят. Дождись завершения запуска.')
  const access=params.access===undefined?(t?.access||g.access):params.access
  if(!phoneScope(g,access))throw Error('Этот доступ не разрешён. Проверь «Проекты и права» на компьютере.')
  if(access==='full'&&params.confirmFull!==true)throw Error('Подтверди полный доступ для этого сообщения.')
  const device={peer:peer.id,session:peer.session,key:g.key,request:m.request,access,confirmFull:access==='full'}
  const created=!t
  if(created)t=prospectiveTask(p,text,{access:access==='full'?'project':access})
  if((t.followups?.length||0)>=10)throw Error('Очередь заполнена.')
  if(!phoneCanSend(t)||overlappingProject(p))throw Error('Сначала проверь состояние проекта на компьютере.')
  if(!phoneGrant(p,t,device))throw Error('Права проекта изменились.')
  const choice=phoneChoice(p,params,files)
  const prepared=!delayed&&choice?directPlan(p,t,{choice,files},t.messages.length):null
  consume()
  if(created){p.counter++;p.tasks.unshift(t)}
  if(delayed){
   db.queueSeq=(db.queueSeq||0)+1
   const q={seq:db.queueSeq,access,mode:params.mode,text,device}
   if(choice)q.choice=choice
   if(files.length){q.files=fileLabels(files);pendingFiles.set(q,files)}
   if(current||hasFollowups(t))(t.followups??=[]).push(q)
   else{t.pending=q;t.state='queued'}
   record(t,'Очередь · '+peer.name+' · '+accessLabels[access]);render()
   try{await persist()}catch(e){
    if(t.pending===q){delete t.pending;t.state='paused'}
    else if(t.followups?.includes(q))removeFollowup(t,q)
    render();throw e
   }
   schedulePhoneUpdate(true)
   return {id:t.id,queued:true}
  }
  record(t,'Получено от '+peer.name+' · '+accessLabels[access])
  execute(p,t,text,params.mode,false,prepared,files,device).catch(e=>notice(String(e)))
  return {id:t.id}
 }
 if(!current?.runId||params.run!==current.runId)throw Error('Запуск изменился. Обнови чат.')
 if(action==='stop'){await stopTask(p,t);return {ok:true}}
 if(action==='answer'){
  const group=current.questions.values().next().value
  if(current.cancelling||!group||group.sending||params.id!==group.key||!linkedQuestion(p,t))throw Error('Вопрос уже изменился.')
  if(params.decline!==true){
   const answers=params.answers
   if(!Array.isArray(answers)||answers.length!==group.fields.length)throw Error('Заполни ответы.')
   const values=group.fields.map((q,i)=>{
    const a=answers[i]
    if(Number.isInteger(a)&&a>=0)return q.options[a]?.label
    if((!q.options.length||q.isOther)&&linkString(a,4000))return a.trim()
   })
   if(values.some(a=>!a))throw Error('Проверь варианты ответа.')
   group.fields.forEach((q,i)=>{q.value=values[i];q.custom=''})
  }
  await answerQuestion(p,t,params.decline===true)
  if(group.error)throw Error('Ответ не принят. Проверь состояние.')
  return {ok:true}
 }
 throw Error('Действие не поддерживается.')
}
async function companionRequest(peer,m){
 const g=grantFor(peer,m.key),p=folderFor(g?.pid),lease=linkLeases.get(m.lease)
 const valid=()=>trusted(peer)&&peer.session===m.session&&!!p&&grantFor(peer,m.key)===g&&g.companion===true&&
  folderFor(g.pid)===p&&lease?.peer===peer&&linkFresh(lease.at,40000)&&linkFresh(m.at,30000)
 const response={type:'deskResult',request:m.request,key:m.key,action:m.action}
 if(!valid())return
 try{
  // Write an intent before taking any action. Network retries cannot spend quota
  // twice, submit an answer twice, or approve another revision after a restart.
  if(['send','answer','stop','merge','wsSave','termStart','termStop','ptyOpen'].includes(m.action)){
   peer.intents=(peer.intents||[]).filter(s=>linkFresh(s.at,120000))
   if(peer.intents.some(s=>s.id===m.request))throw Error('Запрос уже получен. Обнови чат для проверки результата.')
   if(peer.intents.length>=80)throw Error('Слишком много запросов. Подожди минуту.')
   peer.intents.push({id:m.request,at:linkNow()})
   await persist()
   if(!valid())return
  }
  response.data=await phoneAction(p,g,peer,m,valid)
  if(new TextEncoder().encode(JSON.stringify(response)).length>74000)throw Error('Слишком большой ответ. Открой проект на компьютере.')
  if(valid()&&linkKey(m.params?.watch)&&((m.action==='chat'&&m.params.before==null)||(m.action==='tasks'&&!m.params.offset))){
   watchPhone(peer,{id:m.params.watch,key:m.key,task:m.action==='chat'?m.params.task:null},m.at)
  }
 }catch(error){delete response.data;response.error=phoneText(p,error?.message||'Проверь состояние проекта на компьютере.',260)}
 if(trusted(peer)&&peer.session===m.session&&grantFor(peer,m.key)===g&&g.companion)await peerSend(peer,response).catch(linkFailure)
}
