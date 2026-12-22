// Project-scoped run viewer. Only safe structured action records come from
// the host. Chat titles and legacy receipts are joined locally for display.
let agentsView
const agentRoles={analysis:'Анализ',work:'Исполнитель',verify:'Проверка',review:'Ревью'}
const agentOps={read:['file-text','Чтение'],write:['file-diff','Изменение'],search:['search','Поиск']}
const agentTime=at=>Number.isFinite(at)?new Date(at).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit',second:'2-digit'}):''
const agentDate=at=>Number.isFinite(at)?new Date(at).toLocaleDateString('ru-RU',{day:'numeric',month:'short',year:new Date(at).getFullYear()===new Date().getFullYear()?undefined:'numeric'}):'Архив'
const agentTitle=(v,r)=>v.tasks.get(r.task)?.title||r.task
const agentVisible=v=>v&&v===agentsView&&modal.open&&v.panel.isConnected&&project()===v.p
const agentPathList=e=>Array.isArray(e.files)?e.files.filter(f=>typeof f==='string'&&f.length>0):[]
function agentDuration(r){
 if(!r.started||!r.ended&&r.state!=='active')return ''
 return elapsedTime((r.ended||Date.now())-r.started)
}
function elapsedTime(milliseconds){
 const s=Math.max(0,Math.round(milliseconds/1000))
 return s>=3600?Math.floor(s/3600)+' ч '+Math.floor(s/60)%60+' мин':s>=60?Math.floor(s/60)+' мин '+s%60+' с':s+' с'
}
function agentJob(v,r){
 const j=live.get(r?.task)
 return j?.runId&&j.runId===r.runId&&v.tasks.has(r.task)?j:null
}
function agentState(v,r){
 const j=agentJob(v,r)
 return j?.questions?.size?'waiting':r.state
}
function agentMissing(label,hint=''){
 return `<div class="agent-missing">${icon('history',23)}<b>${esc(label)}</b><span>${esc(hint)}</span></div>`
}
function agentFallback(t,m){
 const events=(t.observations||[]).filter(o=>o.runId===m.runId).flatMap(o=>{
  if(o.kind==='files')return [{type:'files',operation:'write',state:'done',text:'Изменение файлов',files:agentPathList(o)}]
  if(o.kind==='tests')return [{type:'command',state:o.test?.exit?'error':'done',text:o.text,files:[]}]
  return []
 })
 return {runId:m.runId,task:t.id,model:m.model,role:m.review?'review':t.team?.steps?.find(s=>s.runId===m.runId)?.kind||'work',
  ended:m.at,count:events.length,state:'done',files:new Set(events.flatMap(agentPathList)).size,errors:events.filter(e=>e.state==='error').length,legacy:events}
}
function agentRows(v,items,includeOld){
 const rows=new Map(items.map(r=>[r.runId,r]))
 const tasks=v.scope?[v.tasks.get(v.scope)]:v.tasks.values()
 for(const t of tasks){
  if(!t)continue
  if(includeOld)for(const m of t.messages){
   if(m.role==='assistant'&&m.runId&&!rows.has(m.runId))rows.set(m.runId,agentFallback(t,m))
  }
  const j=live.get(t.id)
  if(j?.runId&&!rows.has(j.runId)){
   rows.set(j.runId,{runId:j.runId,task:t.id,model:j.model,role:j.agentRole,access:j.access,started:j.started,state:'active',count:0,files:0,errors:0,provisional:true})
  }
 }
 return [...rows.values()].sort((a,b)=>(b.started||b.ended||0)-(a.started||a.ended||0))
}
function agentFiltered(v){
 const q=v.query.trim().toLowerCase()
 return v.rows.filter(r=>(v.filter==='all'||(v.filter==='active'?r.state==='active':r.errors||r.state==='error'))&&
  (!q||[r.task,agentTitle(v,r),modelTitle(r.model),agentRoles[r.role]].join(' ').toLowerCase().includes(q)))
}
function renderAgentList(v){
 const list=$('#agent-list'),rows=agentFiltered(v)
 const seen=rows.length
 let date=''
 const positions=new Map(v.rows.map((r,i)=>[r,i]))
 const buttons=rows.map(r=>{
  const at=r.started||r.ended,day=agentDate(at),s=agentState(v,r)
  const heading=day!==date?`<h3>${esc(day)}</h3>`:''
  date=day
  const label=agentRoles[r.role]||'Агент'
  return heading+`<button class="agent-entry" data-do="agents-run:${positions.get(r)}" aria-pressed="${v.selected===r.runId}">
   <span class="agent-bullet">${mark(sym(r.model),20)}</span>
   <span class="agent-entry-copy">
    <span><b class="cut">${esc(modelTitle(r.model).replace(/^GPT /,''))}</b><time>${agentTime(at).slice(0,5)}</time></span>
    <span class="cut" title="${esc(agentTitle(v,r))}">${esc(agentTitle(v,r))}</span>
    <small>${cardState(s)}<span class="cut">${esc(label)} · ${esc(r.task)}</span>${r.errors?`<i>${icon('circle-x',12)}${number(r.errors)}</i>`:''}</small>
   </span></button>`
 }).join('')
 list.innerHTML=buttons+(!seen?agentMissing(v.rows.length?'Нет совпадений':'Запусков пока нет',v.rows.length?'Измени поиск или фильтр.':'Отправь запрос в этом проекте.'):'')+
  (v.more?`<button class="plain agent-more" data-do="agents-more">Ещё запуски ${icon('chevron-down',14)}</button>`:'')
 $('#agents-scope').innerHTML=`<button data-do="agents-project" aria-pressed="${!v.scope}">Весь проект</button>${v.current?`<button data-do="agents-task" aria-pressed="${!!v.scope}">${esc(v.current.id)}</button>`:''}`
 $('#agent-filters').innerHTML=[['all','Все'],['active','В работе'],['error','С ошибками']].map(([key,title])=>
  `<button data-do="agents-filter:${key}" aria-pressed="${key===v.filter}">${title}</button>`).join('')
}
function agentFileIndex(events){
 const files=new Map()
 for(const e of events)for(const path of agentPathList(e)){
  if(!files.has(path))files.set(path,{path,ops:new Set(),events:[]})
  const f=files.get(path)
  if(Object.hasOwn(agentOps,e.operation))f.ops.add(e.operation)
  f.events.push(e)
 }
 return [...files.values()]
}
function agentFileRows(v){
 const q=v.path.trim().toLowerCase()
 const bucket=v.files.filter(f=>f.path.toLowerCase().includes(q))
 const body=bucket.map(f=>{
  const i=f.path.lastIndexOf('/')+1,history=f.events
  return `<details class="agent-file">
   <summary>${icon('file-code-2',17)}<span title="${esc(f.path)}"><b>${esc(f.path.slice(i))}</b><small>${esc(f.path.slice(0,i)||'Корень проекта')}</small></span>
    <span class="agent-ops">${[...f.ops].map(op=>`<span class="op-${op}">${agentOps[op][1]}</span>`).join('')}</span>
    <small>×${history.length}</small>${icon('chevron-down',15)}</summary>
    <div><code>${esc(f.path)}</code>${history.map(e=>`<div>${agentTime(e.at)} ${esc(e.text)} · ${esc(liveStates[e.state]?.[1])}</div>`).join('')}</div>
  </details>`
 }).join('')
 return body||agentMissing(v.eventTotal>v.events.length?'В загруженных действиях нет совпадений':q?'Путь не найден':'Нет файлов в журнале',q?'Проверь имя файла.':'Здесь появятся пути, которые Codex сообщил при чтении, поиске или правке.')
}
function agentActionRows(v){
 const origin=v.tasks.get(v.detail?.task)
 const inspect=origin&&!origin.private&&!origin.portable&&!origin.remote
 const events=v.tab==='errors'?v.events.filter(e=>e.state==='error'):v.events
 if(!events.length&&v.eventTotal>v.events.length)return agentMissing('В загруженных действиях нет совпадений','Загрузи следующие действия для проверки.')
 if(!events.length)return agentMissing(v.tab==='errors'?'Ошибок действий нет':v.detail?.state==='active'?'Жду действий агента':'Действий не записано',
  v.detail?.legacy?'В старых запусках доступны только ранее сохранённые результаты.':v.detail?.state==='error'?'Подробности запуска смотри в чате.':'Операции появятся, когда Codex сообщит о них.')
 return `<ol class="agent-events">${events.map((e,index)=>{
  const info=liveStates[e.state]||liveStates.unknown,op=agentOps[e.operation]
  const paths=agentPathList(e)
  return `<li><time>${agentTime(e.at)}</time>
   <i>${icon(op?.[0]||liveTypes[e.type]?.[0]||'activity',16)}</i>
   <div><span>${esc(e.text||op?.[1]||liveTypes[e.type]?.[1])}</span>${e.detail?`<small>${esc(e.detail)}</small>`:''}${inspect?actionInspection(e.type,e.inspection,index):''}
   ${paths.map(f=>`<button data-do="agents-path:${v.pathIds.get(f)}" class="agent-path" title="Показать действия с файлом">${esc(f)}</button>`).join('')}</div>
   <span class="state ${esc(e.state)}" role="img" aria-label="${esc(info[1])}" title="${esc(info[1])}">${icon(info[0],15)}</span></li>`
 }).join('')}</ol>`
}
function drawAgentEvents(v){
 const el=$('#agent-scroll')
 if(!el)return
 const scroll=el.scrollTop,follow=v.tab==='actions'&&el.scrollHeight-el.clientHeight-scroll<40
 const expanded=new Set([...el.querySelectorAll('.agent-file[open] code')].map(e=>e.textContent))
 const details=new Set([...el.querySelectorAll('[data-inspect][open]')].map(e=>e.dataset.inspect))
 const focus=el.contains(document.activeElement)?document.activeElement:null
 const active=focus?.closest('[data-inspect]')?.dataset.inspect
 el.innerHTML=(v.tab==='files'?agentFileRows(v):agentActionRows(v))+
  (v.eventTotal>v.events.length?`<button class="plain agent-more" data-do="agents-next">Загрузить ещё · ${number(v.events.length)} из ${number(v.eventTotal)}</button>`:'')
 for(const code of el.querySelectorAll('.agent-file code'))if(expanded.has(code.textContent))code.closest('details').open=true
 for(const item of el.querySelectorAll('[data-inspect]')){
  if(details.has(item.dataset.inspect))item.open=true
  if(active===item.dataset.inspect)item.querySelector(focus.matches('summary')?'summary':'.inspection-copy')?.focus({preventScroll:true})
 }
 el.scrollTop=follow&&v.detail?.state==='active'?el.scrollHeight:scroll
}
function renderAgentDetail(v){
 const r=v.detail,pane=$('#agent-detail')
 if(!r){
  pane.innerHTML=agentMissing('История агентов','Выбери запуск слева, чтобы увидеть его действия и файлы.')
  return
 }
 const j=agentJob(v,r),s=agentState(v,r),title=agentTitle(v,r)
 const same=pane.dataset.run===r.runId&&$('#agent-scroll')
 if(!same){
  pane.dataset.run=r.runId
  pane.innerHTML=`<div id="agent-meta"></div><div class="agent-tabs" id="agent-tabs"></div>
   <label id="agent-path-search">${icon('search',15)}<input type="search" aria-label="Поиск по пути файла" placeholder="Найти файл" maxlength="300"></label>
   <div id="agent-scroll" tabindex="0" aria-label="Действия и файлы"></div>`
  $('#agent-path-search input').oninput=e=>{v.path=e.target.value;drawAgentEvents(v)}
 }
 const duration=agentDuration(r)
 const message=v.tasks.get(r.task)?.messages?.find(m=>m.runId===r.runId&&m.role==='assistant')
 const timing=message?.timings
 const ms=value=>value>=60000?elapsedTime(value):value<1000?value+' мс':(value/1000).toLocaleString('ru-RU',{maximumFractionDigits:2})+' с'
 const stages=timing?[
  'Подготовка '+ms(timing.prepareMs),
  timing.sessionMs!=null?(timing.reused?'Готовая сессия':'Подключение')+' '+ms(Math.max(0,timing.sessionMs-timing.prepareMs)):'',
  timing.firstMs<timing.totalMs&&timing.firstMs!==timing.textMs?'Первое действие '+ms(timing.firstMs):'',
  timing.textMs!=null&&timing.textMs<timing.totalMs?'Начало ответа '+ms(timing.textMs):'',
  'Всего '+ms(timing.totalMs)
 ].filter(Boolean):null
 const effort=r.effort||j?.effort||message?.effort
 const usage=Number.isFinite(message?.usage)?number(message.usage)+' ток. за запуск':r.tokens?number(r.tokens)+' ток. в сессии':''
 const meta=[agentRoles[r.role],accessLabels[r.access],effort?'Effort · '+effort:'',usage,agentDate(r.started||r.ended)+' '+agentTime(r.started||r.ended),timing?'':duration].filter(Boolean)
 $('#agent-meta').innerHTML=`<div class="agent-heading">${mark(sym(r.model),24)}<h3 class="cut">${esc(modelTitle(r.model))}</h3>
   <span class="status ${esc(s)}">${cardState(s)}${esc(statuses[s])}</span>
   ${j?`<button class="live-stop" data-do="agents-stop" ${j.cancelling?'disabled':''}>${icon('square',12)}Остановить</button>`:''}</div>
   <button class="agent-open" data-do="agents-chat" ${v.tasks.has(r.task)?'':'disabled'} title="Открыть задачу"><span class="cut">${esc(r.task)} · ${esc(title)}</span>${icon('arrow-up-right',15)}</button>
   <div class="agent-meta-row">${meta.map(esc).join(' · ')}</div>
   ${stages?`<div class="agent-meta-row agent-timing">${stages.map(s=>'<span>'+esc(s)+'</span>').join('')}</div>`:''}
   ${r.legacy?'<small>Архив · доступны сохранённые результаты прошлой версии</small>':''}
   ${j?`<div class="agent-progress cut">${esc(j.questions?.size?'Нужен ответ в чате':j.status)}</div>`:''}`
 $('#agent-tabs').innerHTML=[['actions','Ход работы',v.eventTotal],['files','Файлы',r.files],['errors','Ошибки',r.errors]].map(([key,title,n])=>
  `<button data-do="agents-tab:${key}" aria-pressed="${key===v.tab}">${title}<span>${number(n)}</span></button>`).join('')
 $('#agent-path-search').hidden=v.tab!=='files'
 const field=$('#agent-path-search input')
 if(field.value!==v.path)field.value=v.path
 drawAgentEvents(v)
}
const agentHistory=(v,task=null,run=null,offset=0)=>invoke('agent_history',{cwd:v.p.cwd,task,run,offset})
function setAgentData(v,summary,rows,total){
 v.detail=summary;v.events=rows;v.eventTotal=total
 v.files=agentFileIndex(rows)
 v.pathIds=new Map(v.files.map((f,i)=>[f.path,i]))
 renderAgentDetail(v)
}
function agentWarning(v,reason){
 if(!agentVisible(v))return
 const banner=$('#agent-warning')
 banner.textContent=reason
 banner.hidden=!reason
}
async function loadAgentDetail(v,r,offset=0){
 const seq=++v.detailSeq
 if(!r)return setAgentData(v,null,[],0)
 if(r.legacy||r.provisional)return setAgentData(v,r,r.legacy||[],r.count)
 if(r.runId!==v.detail?.runId)$('#agent-detail').innerHTML=agentMissing('Загружаю действия…')
 try{
  // A refresh should not discard older pages already requested by the user.
  // Read through the newest page during a live run. Keep closed pages immutable.
  const same=v.detail?.runId===r.runId
  const retained=same?v.events.length:0
  let next=offset,rows=offset?v.events.slice():[],result
  if(same&&!offset&&retained>=200){
   const pending=v.events.findIndex(e=>e.state==='running')
   next=Math.floor((pending<0?retained-1:pending)/200)*200
   rows=v.events.slice(0,next)
  }
  do{
   result=await agentHistory(v,r.task,r.runId,next)
   if(!agentVisible(v)||v.detailSeq!==seq)return
   if(result.run.task!==r.task||result.run.runId!==r.runId)throw Error('Запуск изменился')
   rows.push(...result.items)
   next=rows.length
  }while(result.items.length&&next<result.total&&(next<retained||r.state==='active'||same&&v.detail?.state==='active'))
  setAgentData(v,result.run,rows,result.total)
 }catch{
  if(!agentVisible(v)||v.detailSeq!==seq)return
  if(!offset)setAgentData(v,r,[],0)
  agentWarning(v,'Не удалось получить действия. Обнови журнал.')
 }
}
function selectAgentRow(v,r){
 const trigger=document.activeElement?.closest('#agent-list button,#agent-filters button')
 const change=r?.runId!==v.selected
 if(change){v.path='';v.tab='actions';v.jump=null}
 v.selected=r?.runId
 renderAgentList(v)
 if(trigger)v.panel.querySelector('[data-do="'+CSS.escape(trigger.dataset.do)+'"]')?.focus({preventScroll:true})
 if(change||!v.detail||v.detail.runId!==v.selected)return loadAgentDetail(v,r)
}
function agentsRefilter(v){
 const rows=agentFiltered(v)
 return selectAgentRow(v,rows.find(r=>r.runId===v.selected)||rows[0])
}
async function loadAgents(v,more=false){
 const seq=++v.seq,offset=more?v.history.length:0
 const prevRows=v.history
 const remember=document.activeElement?.closest('#agents-panel button')?.dataset.do
 const list=$('#agent-list'),scroll=list.scrollTop
 let result
 try{
  result=await agentHistory(v,v.scope,null,offset)
  if(!Array.isArray(result?.items))throw Error()
 }catch{
  if(!agentVisible(v)||seq!==v.seq)return
  agentWarning(v,'Не удалось загрузить журнал. Показаны доступные записи чата.')
  if(v.history.length)return
  result={items:[],total:0,failed:true}
 }
 if(!agentVisible(v)||seq!==v.seq)return
 if(!result.failed)agentWarning(v,'')
 // Keep already requested older pages when an event refreshes page one.
 const merged=more?[...prevRows,...result.items]:[...result.items,...prevRows.slice(result.items.length)]
 v.history=[...new Map(merged.map(r=>[r.runId,r])).values()]
 v.more=v.history.length<result.total
 v.rows=agentRows(v,v.history,!v.more)
 if(v.jump&&!v.rows.some(r=>r.runId===v.jump.runId)&&v.more){
  try{
   const detail=await agentHistory(v,v.jump.task,v.jump.runId)
   if(!agentVisible(v)||seq!==v.seq)return
   if(detail.run)v.rows.push(detail.run)
  }catch{
   if(!agentVisible(v)||seq!==v.seq)return
   const t=v.tasks.get(v.jump.task),m=t?.messages.find(m=>m.runId===v.jump.runId)
   if(m)v.rows.push(agentFallback(t,m))
  }
 }
 const visible=agentFiltered(v)
 const r=visible.find(row=>row.runId===v.selected)||visible[0]
 if(v.selected!==r?.runId){v.tab='actions';v.path=''}
 v.selected=r?.runId
 renderAgentList(v)
 list.scrollTop=scroll
 if(v.jump&&v.jump.runId===v.selected&&!v.positioned){
  list.querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest'})
  v.positioned=true
 }
 if(v.refresh||!v.detail||r?.runId!==v.detail.runId||v.detail.state==='active'||v.detail.count!==r?.count||!!v.detail.legacy!==!!r?.legacy){
  v.refresh=false
  await loadAgentDetail(v,r)
 }else if(r)renderAgentDetail(v)
 if(!agentVisible(v)||seq!==v.seq)return
 if(remember&&document.activeElement===document.body)Array.from(v.panel.querySelectorAll('button')).find(b=>b.dataset.do===remember)?.focus({preventScroll:true})
}
function agentsChanged(p){
 const v=agentsView
 if(!agentVisible(v)||p!==v.p||v.timer)return
 v.timer=setTimeout(()=>{
  v.timer=0
  if(agentVisible(v))loadAgents(v).catch(fail)
 },250)
}
async function openAgents(scope=null,runId=null){
 const p=project(),current=task()
 if(!p)return
 popup('Агенты · '+p.name,`<div id="agents-panel">
  <div class="agent-rail">
   <div class="agent-controls"><div id="agents-scope" class="seg"></div>
    <label class="agent-find">${icon('search',16)}<input type="search" maxlength="180" id="agent-query" placeholder="Модель или задача" aria-label="Поиск по модели или задаче"></label>
    <div id="agent-filters"></div></div>
   <div id="agent-list" aria-label="Запуски">${agentMissing('Загружаю запуски…')}</div>
  </div>
  <div id="agent-detail"></div>
  <div class="agent-foot"><span id="agent-warning" role="status" hidden></span><span class="agent-caption">${icon('hard-drive',14)}Только на этом компьютере · действия, о которых сообщил Codex</span>
   <button data-do="agents-refresh">${icon('refresh-cw',14)}Обновить</button></div>
 </div>`,true)
 modal.classList.add('agents-modal')
 const v=agentsView={p,current,scope,panel:$('#agents-panel'),tasks:new Map(p.tasks.map(t=>[t.id,t])),
  seq:0,detailSeq:0,filter:'all',tab:'actions',path:'',query:'',history:[],rows:[],events:[],selected:runId,
  jump:runId?{task:scope,runId}:null}
 $('#agent-query').oninput=e=>{v.query=e.target.value;agentsRefilter(v)}
 await loadAgents(v)
}
modal.addEventListener('close',()=>{
 if(!agentsView||modal.open)return
 clearTimeout(agentsView.timer)
 agentsView=null
})
async function agentCommand(cmd,arg){
 const t=task(),v=agentsView
 if(cmd==='agents')return openAgents()
 if(cmd==='agents-message'&&t)return openAgents(t.id,t.messages[Number(arg)]?.runId)
 if(cmd==='agents-task'&&!agentVisible(v))return openAgents(t?.id||null,live.get(t?.id)?.runId)
 if(!agentVisible(v))return
 switch(cmd){
  case 'agents-task':case 'agents-project':{
   v.scope=cmd==='agents-task'?v.current?.id:null
   v.history=[];v.rows=[];v.jump=null;v.selected=null;v.filter='all';v.query='';v.detailSeq++
   $('#agent-query').value='';$('#agent-list').scrollTop=0
   return loadAgents(v)
  }
  case 'agents-run':return selectAgentRow(v,v.rows[Number(arg)])
  case 'agents-filter':v.filter=arg;return agentsRefilter(v)
  case 'agents-more':return loadAgents(v,true)
  case 'agents-next':return loadAgentDetail(v,v.detail,v.events.length)
  case 'agents-refresh':v.refresh=true;return loadAgents(v)
  case 'agents-chat':if(v.tasks.has(v.detail?.task))return selectTask(v.detail.task);return
  case 'agents-stop':if(agentJob(v,v.detail)){
   const pending=stopTask(v.p,v.tasks.get(v.detail.task))
   renderAgentDetail(v);return pending
  }return
  case 'agents-path':v.path=v.files[Number(arg)]?.path||'';v.tab='files';break
  case 'agents-tab':v.tab=arg;v.path='';break
  default:return
 }
 renderAgentDetail(v)
 $('#agent-scroll').scrollTop=0
 if(v.tab==='files')$('#agent-path-search input').focus()
 else $('#agent-tabs [aria-pressed=true]')?.focus({preventScroll:true})
}
