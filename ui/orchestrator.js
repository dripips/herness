// The only interface to the desktop host. No API credentials enter the webview.
const invoke = (cmd,params={})=>window.__TAURI__.core.invoke(cmd,params)
const platform = navigator.userAgent.includes('Windows')?'Windows':'macOS'
let db={projects:[],mode:'auto'}, account={}, catalog={}, uiError='', toastTimer, reporting=false, saveTail=Promise.resolve()
const drafts=new Map(), live=new Map(), full=new Set()
const project=()=>db.projects.find(p=>p.id===db.pid)
const task=()=>project()?.tasks.find(t=>t.id===project()?.sel)
const today=()=>new Date().toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'})
const modeLabels={auto:'Авто',eco:'Экономно',deep:'С ревью',team:'Команда',direct:'Codex'}
const accessLabels={project:'Рабочая папка',read:'Только чтение',full:'Полный доступ'}
// Verification is a display outcome. A completed turn stays completed in the scheduler.
const checkFailed=t=>t.state==='done'&&t.messages?.at(-1)?.checkWarning===true
const displayState=t=>checkFailed(t)?'error':t.state
const displayLabel=t=>checkFailed(t)?'Ошибка проверки':statuses[t.state]
const statuses={queued:'В очереди',active:'В работе',waiting:'Нужен ответ',paused:'Пауза',done:'Готово',error:'Ошибка'}
const modelIds={sol:'gpt-6.2-sol',astra:'gpt-6.3-astra',luna:'gpt-6-luna',terra:'gpt-6.1-terra'}
const modelTitle=m=>(m||'Codex').replace('gpt-','GPT ').replace(/-(\w)/g,(_,x)=>' '+x.toUpperCase())
const sym=m=>Object.keys(modelIds).find(s=>m?.endsWith(s))||'lead'
const blankId=p=>p?.id+'-new'
const activeId=()=>task()?.id||blankId(project())
const effective=(t=task())=>full.has(t?.id||activeId())?'full':(t?t.access:project()?.nextAccess)||'project'
// A phone permission applies to one run. Keep the desktop draft, future
// submissions and the native full-access confirmation entirely separate.
const runAccess=t=>live.get(t.id)?.device?.access??effective(t)
const words=s=>s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w=>w.length>3).map(w=>w.slice(0,5))
const overlaps=(a,b)=>{const set=new Set(words(a));return words(b).filter(w=>set.has(w)).length}
function persist(){
 const data=structuredClone(db)
 saveTail=saveTail.catch(()=>{}).then(()=>invoke('save_state',{data}))
 saveTail.catch(error=>{uiError='Не удалось сохранить данные. '+String(error);notice(uiError)})
 return saveTail
}
function record(t,text){
 t.log=[...(t.log||[]).slice(-79),{time:today(),text}]
}
function pickModel(text,p,t,mode,files,computer=false){
 const route=selectRoute(text,t,mode,files,computer)
 const skills=chosenSkills(p,text,t)
 const memo=t.private||t.portable?[]:p.memo.filter(n=>n.pinned&&!n.outdated)
 for(const n of p.memo){
  if(memoryEnabled(p,t)&&!n.outdated&&!n.pinned&&memo.length<6&&overlaps(n.title+' '+n.text,t.title+' '+text)>0&&JSON.stringify([...memo,n]).length<6000)memo.push(n)
 }
 return {...route,skills,memo}
}
function prospectiveTask(p,title,extra={}){
 const id=p.code+'-'+String(p.counter+1).padStart(3,'0')
 return {id,title:title.trim().replace(/\s+/g,' ').replace(/^(.{97}).{4,}$/u,'$1…'),state:'paused',messages:[],access:'project',log:[],...extra}
}
function newTask(p,title,extra={}){
 const t=prospectiveTask(p,title,extra)
 p.counter++;p.tasks.unshift(t);p.sel=t.id
 return t
}
async function inspectAccount(){
 const version=limitVersion
 const data=await invoke('inspect')
 // A parallel project may have supplied fresher usage while the catalogue
 // was being read. Keep that usage, but still validate the returned models.
 if(version===limitVersion||data.auth!=='chatgpt')accountSnapshot(data)
 else if(account.auth==='chatgpt')accountSnapshot({...data,limits:account.limits})
 return data
}
async function inspectCodex(){
 if(reporting)return
 reporting=true
 try{await inspectAccount()}
 catch(error){account={error:String(error)}}
 finally{reporting=false;refreshConnection()}
}
function trackThread(t,thread,sent){
 if(t.thread!==thread){
  // Codex reports a cumulative count for each thread.
  t.closedTokens=(t.closedTokens||0)+(t.tokens||0)
  delete t.tokens
  t.thread=thread
  t.threadLookup=sent.lookup
  t.threadSudo=!!sent.sshSudo
 }
}
async function turn(p,t,plan,text,review,stage=null){
 const channel=new window.__TAURI__.core.Channel()
 const job=live.get(t.id)
 if(job.device&&!phoneGrant(p,t,job.device))throw Error('Доступ с телефона отозван.')
 const started=job.submitted??performance.now()
 delete job.submitted
 const timings={}
 const sinceStart=()=>Math.round(performance.now()-started)
 const reply=review&&!plan.reviewOnly&&!t.outdated?.['assistant:'+ (plan.priorCount+1)]?t.messages[plan.priorCount+1]?.text:null
 const sent=stage?.sent||materialize(p,t,plan,text,review,reply)
 if(plan.direct)directRoute(p,plan.files,plan.computer,plan)
 if(!fitsRequest(sent.prompt))throw Error('Запрос превышает 256 000 байт. Уменьши контекст перед отправкой.')
 if(!stage)contextReceipt(t,plan,sent,review)
 const primary=stage?stage.sent.primary:!review
 const runId=job.runId=stage?.entry.runId||runKey()
 const role=stage?.entry.model||(review?plan.reviewer:plan.id)
 const access=stage?.sent.access||(review?'read':runAccess(t))
 const before=sent.thread&&sent.thread===t.thread?t.tokens||0:0
 const agentRole=job.agentRole=stage?.entry.kind||(review?'review':'work')
 job.started=Date.now();job.access=access;job.limitUpdated=false
 if(stage)stage.entry.runId=runId
 const stageLabel=stage?.entry.title||(review?'Независимая проверка':'')
 job.status=stageLabel||'Запуск исполнителя'
 job.partial='';job.model=role;job.review=review
 record(t,(review?'Ревью':'Запуск')+' · '+modelTitle(role)+' · '+accessLabels[access])
 const projectSkills=sent.skills.filter(name=>name.startsWith('herness-'))
 const computer=!!job.control&&!review&&!stage
 if(computer&&(access!=='project'||sent.thread||t.remote||t.portable||!plan.computer))throw Error('Проверь доступ к компьютеру.')
 if(!compatibleModels(plan.files,computer).includes(role))throw Error('Модель больше недоступна для этих материалов. Проверь подключение.')
 const req={cwd:p.cwd,memory:sent.lookup,projectSkills,prompt:sent.prompt,model:role,
  effort:supportedDepth(role,stage?.entry.effort||(review?'high':plan.effort)),access,thread:sent.thread}
 const sshContext=serverContext(p,t,job,plan,access,review)
 if(sshContext){
  if(!fitsRequest(req.prompt+sshContext))throw Error('Для профилей SSH не осталось места. Уменьши контекст задачи.')
  req.prompt+=sshContext
  const allowed=agentServers(p,t,job,plan,access,review).filter(serverSudo).map(s=>s.sudoId)
  if(allowed.length&&agentRole==='work'){
   if(sent.thread&&!t.threadSudo)throw Error('Разрешения sudo изменились. Открой предварительный просмотр ещё раз.')
   req.sshSudo=allowed
   sent.sshSudo=true
  }
  record(t,'Добавлены разрешённые профили SSH')
 }
 job.effort=req.effort
 if(stage)stage.entry.effort=req.effort
 if(!stage&&review)t.last.reviewEffort=req.effort
 else if(!stage||primary||stage.entry===t.team.steps[t.team.previous]&&!t.team.steps.slice(t.team.previous).some(s=>s.kind==='work'))t.last.effort=req.effort
 if(computer)req.computer=true
 if(sent.images.length)req.images=sent.images
 // A finished turn can still end with a failed verification command.
 // Keep the command outcome separate from scheduler completion and retries.
 let lastCheckFailed=false
 let observed=0
 function observe(event){
  const action={text:event.text,time:today(),kind:event.activity,at:t.messages.length,runId}
  if(action.kind==='files'){
   job.changedFiles=true
   if(Array.isArray(event.files))action.files=event.files
  }
  if(action.kind==='tests'&&event.test)action.test=event.test
  t.observations??=[]
  t.observations.push(action)
  observed++
  record(t,event.text)
 }
 channel.onmessage=event=>{
  if(live.get(t.id)!==job||job.runId!==runId)return
  if(event.kind==='limits'){limitEvent(event.update);job.limitUpdated=true;return}
  if(event.kind==='thread'){
   timings.sessionMs=sinceStart()
   timings.reused=!!event.reused
  }
  if(event.kind==='delta'&&event.text){
   timings.textMs??=sinceStart()
   timings.firstMs??=timings.textMs
  }else if(['activity','observation','question','approval'].includes(event.kind))timings.firstMs??=sinceStart()
  if(event.kind==='activity'&&event.state==='done'&&(event.operation==='write'||event.type==='files'))job.changedFiles=true
  if((agentRole==='verify'||agentRole==='review')&&event.kind==='activity'&&event.type==='command'&&['done','error'].includes(event.state)){
   lastCheckFailed=event.state==='error'
  }
  if(event.kind==='historyWarning'){notice('Часть действий не удалось записать в историю агентов.');return}
  if(event.kind==='question'||event.kind==='approval')setRetry(t,job)
  schedulePhoneUpdate(event.kind==='question'||event.kind==='approval',!!t.remote?.progress)
  if(questionEvent(p,t,job,event)){agentsChanged(p);return}
  const progress=(event.kind==='activity'||event.kind==='observation')&&liveEvent(t,job,event)
  if(event.kind==='observation')observe(event)
  if(event.kind==='activity'||event.kind==='thread'||event.kind==='observation')agentsChanged(p)
  if(event.kind==='thread'&&primary&&!computer){
   record(t,event.reused?'Codex · продолжение в том же процессе':sent.thread?'Codex · сессия восстановлена':'Codex · новая сессия')
   if(t.thread!==event.thread){
    trackThread(t,event.thread,sent);persist().catch(()=>{})
   }
  }
  if(event.kind==='delta')job.partial+=event.text
  if(!job.cancelling&&!job.questions.size){
   // Codex sends no new status after a retry, a comment or a completed action.
   if(progress||event.kind==='thread'||event.kind==='delta'&&event.text)setRetry(t,job)
   if(event.kind==='status'){
    setRetry(t,job,event.retry)
    job.status=stageLabel?stageLabel+' · '+event.text:event.text
    record(t,event.text)
   }else if(event.kind==='delta'&&event.text)job.status=stageLabel||'Пишу ответ'
   else if(event.kind==='thread'||progress)job.status=stageLabel||liveActionStatus(t,runId)||'Агент работает'
  }
  updateLive(t)
 }
 agentsChanged(p)
 if(review&&!stage)updateLive(t)
 else render(task()===t)
 let result
 try{
  timings.prepareMs=sinceStart()
  const phone=job.device&&access==='full'?job.device:undefined
  result=await invoke('launch',{id:t.id,runId,agentRole,req,events:channel,...(phone?{phone}:{})})
 }finally{
  job.runId=null
  if(job.retry?.kind==='capacity'&&(!result||job.cancelling))markCapacity(role)
  setRetry(t,job)
 }
 timings.totalMs=sinceStart()
 timings.firstMs??=timings.totalMs
 if(result.text)timings.textMs??=timings.totalMs
 job.questions.clear();t.state='active'
 // The host returns only the numeric fields present in rolling quota updates.
 if(!job.limitUpdated&&result.limitUpdate)limitEvent(result.limitUpdate)
 if(!result.limitUpdate&&!job.limitUpdated)afterUsage()
 for(const event of result.observations?.slice(observed)||[])observe(event)
 if(primary&&!computer)trackThread(t,result.thread,sent)
 const usage=result.tokens>0?Math.max(0,result.tokens-(result.thread===sent.thread?before:0)):null
 if(stage&&usage!=null)stage.entry.tokens=usage
 if(lastCheckFailed){
  if(stage)stage.entry.checkWarning=true
  record(t,checkWarningText)
 }
 t.messages.push({role:'assistant',...(lastCheckFailed?{checkWarning:true}:{}),...(plan.direct?{direct:true}:{}),...(stage&&sent.last&&!primary?{handoff:true}:{}),text:result.text,model:role,review,runId,effort:req.effort,usage,timings,
  ...(result.generated?.length?{generated:result.generated}:{}),...(result.imageWarning?{imageWarning:result.imageWarning}:{}),...(stage?{step:stage.entry.title,final:sent.last}:{}),time:today(),at:Date.now()})
 if(computer){
  // The next turn should include this exchange via the bounded archive.
  // Neither the private tool thread nor a stale pre-control thread can do that.
  t.closedTokens=(t.closedTokens||0)+(t.tokens||0)+(result.tokens||0)
  delete t.thread;delete t.threadLookup;delete t.threadSudo;delete t.tokens
 }
 else if(!primary)t.reviewTokens=(t.reviewTokens||0)+(result.tokens||0)
 else t.tokens=result.tokens||t.tokens||0
 record(t,(review?'Ревью':'Ответ')+' завершено')
}
const retryAttachments=new WeakMap()
async function execute(p,t,text,mode=db.mode,reviewOnly=false,prepared=null,files=prepared?.files||[],device=null){
 const priorCount=t.messages.length
 if(live.has(t.id)||t.pending)return
 if(device&&(full.has(t.id)||!phoneGrant(p,t,device)))throw Error('Разрешение запуска с телефона изменилось.')
 if(device?.access==='full')t.phoneRun=device
 const job={device,submitted:performance.now(),partial:'',status:'Подготовка контекста',questions:new Map(),files}
 if(prepared?.computer){
  if(live.size||t.remote||t.portable||prepared.team||effective(t)!=='project'||reviewOnly||!prepared.fresh)throw Error('Управление компьютером доступно только в локальном запуске.')
  job.control={p,t}
 }
 live.set(t.id,job);startLive(t,job)
 t.launchId=runKey()
 const linked=t.remote&&!t.remote.closed
 t.retryPreview=!!prepared&&(!prepared.direct||!!prepared.preview||!!prepared.computer||!!files.length)
 t.state='active';delete t.error;delete t.outdated?.['error:0']
 if(prepared?.team)beginTeam(t,prepared,priorCount)
 else delete t.team
 if(!reviewOnly&&!prepared?.team?.resume){
  delete t.needsReview
  t.messages.push({role:'user',text,...(files.length?{files:fileLabels(files)}:{}),time:today(),at:Date.now()})
  if(files.length&&!t.private&&!t.remote&&!t.portable)savePhonePreviews(p,t,t.messages.at(-1),files).catch(()=>notice('Не удалось сохранить миниатюры вложений для телефона.'))
 }
 schedulePhoneUpdate(true)
 render(task()===t)
 try{
  // Only local, unprepared runs may overlap the durable save with read-only
  // planning. Recall excludes this task. Dispatch still requires both to succeed.
  let plan=prepared
  if(!linked&&!prepared){
   const [,collected]=await Promise.all([persist(),collectPlan(p,t,text,mode,job,priorCount,reviewOnly)])
   plan=collected
  }else await persist()
  if(linked){
   if(job.cancelling||!jobGrant(t,p))throw Error('Разрешение отозвано.')
   statusToPeer(p,t).catch(linkFailure)
  }
  plan??=await collectPlan(p,t,text,mode,job,priorCount,reviewOnly)
  if(job.cancelling)throw Error('Запрос остановлен')
  if(plan.team){
   if(!prepared?.team)beginTeam(t,plan,priorCount)
   await runTeam(p,t,text,plan,job)
  }
  else{
  if(linked&&(!jobGrant(t,p)||t.access!==t.remote.access||effective(t)!==t.remote.access))throw Error('Доступ изменился.')
  if(prepared&&!reviewOnly)await validateSnippets(p,t,plan)
  if(job.cancelling)throw Error('Запрос остановлен')
  if(!reviewOnly)await turn(p,t,plan,text,false)
  if(plan.reviewer&&!job.cancelling){
   t.needsReview=true
   delete job.control
   job.partial='';job.review=true;job.status='Независимая проверка'
   await persist();render(task()===t)
   if(!job.cancelling){
    await turn(p,t,plan,text,true)
    delete t.needsReview
   }
  }
  }
  t.state=job.cancelling?'paused':'done'
  if(t.state==='done')delete t.retryPreview
 }catch(e){
  if(!job.cancelling)noteCapacity(job.model,e)
  t.state=job.cancelling?'paused':'error'
  t.error=job.cancelling?'Задача остановлена. Проверь уже внесённые изменения.':String(e)
  if(t.needsReview)t.error='Ответ исполнителя сохранён. Ревью не завершено. '+t.error
  record(t,t.error)
 }finally{
  finishTeam(t,job)
  if(files.length&&t.state!=='done')retryAttachments.set(t,files)
  else retryAttachments.delete(t)
  if(linked)updateRemote(p,t)
  if(job.changedFiles)scheduleGraph(p)
  if(t.state==='done')t.offerChanges=!t.remote&&!t.portable&&!t.private&&(!!job.changedFiles||runAccess(t)!=='read'&&/сдела|измен|добав|исправ|почин|созд|внедр|рефактор|обнови|реализ|разраб|\b(?:fix|implement|add|refactor|create|update)\b/iu.test(text))
  delete t.phoneRun
  if(!device&&full.delete(t.id))await invoke('access_grant',{cwd:p.cwd,id:t.id,enable:false}).catch(()=>{})
  endLive(t,job);live.delete(t.id);agentsChanged(p)
  if(t.state!=='done')holdQueue(p)
  render(task()===t)
  if(t.state==='done'||t.state==='error')inboxPush(p,t,displayState(t),checkFailed(t)?checkWarningText:'').catch(fail)
  else inboxRefresh()
  try{await persist()}catch(e){holdQueue(p);render();throw e}
  if(linked)statusToPeer(p,t).catch(linkFailure)
  schedulePhoneUpdate(true)
  if(linked)linkPulse=0
  if(t.state==='done')advance(p)
 }
}
