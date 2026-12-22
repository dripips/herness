// The feed stays in memory. An explicit project grant may send a filtered
// progress snapshot to the device that originated a remote request.
const liveFeeds=new WeakMap()
// The local inspector is deliberately absent from the serializable progress
// rows. Only the native agent history retains these details between launches.
const liveInspections=new WeakMap()
function inspectionAddress(raw){
 if(typeof raw!=='string'||raw.length>512||/[\s\\%?#@=;\u0000-\u001f]/.test(raw))return ''
 try{
  const u=new URL(raw)
  if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.port||
    !/^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/i.test(u.hostname)||/\.(?:local|localhost|lan|internal|home|corp)$/.test(u.hostname))return ''
  return u.href
 }catch{return ''}
}
function actionInspection(type,data,key,open=false){
 if(!data||!['command','search'].includes(type))return ''
 let masked=!!data.masked
 const entries=[]
 function add(label,value,copy=false){
  if(typeof value!=='string'||!value.trim())return
  if(value.length>1536||/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)||
    /(?:password|passwd|secret|token|authorization|cookie|api[_-]?key|пароль|токен|секрет|bearer\s)/i.test(value)){
   masked=true;return
  }
  entries.push({label,value,copy})
 }
 if(type==='command')add('Команда',data.command,true)
 else{
  if(Array.isArray(data.queries))for(const query of data.queries.slice(0,4))add('Запрос',query)
  add('На странице',data.pattern)
  if(Array.isArray(data.urls))for(const raw of data.urls.slice(0,6)){
   const address=inspectionAddress(raw)
   if(address)add('Адрес',address,true)
   else masked=true
  }
 }
 const hidden=masked?'<small class="inspection-masked">Часть данных скрыта</small>':''
 if(!entries.length)return hidden
 const first=entries[0],count=entries.length>1?'<span class="inspection-count">+'+(entries.length-1)+'</span>':''
 const body=entries.map(({label,value,copy})=>{
  const title=label==='Адрес'?'Скопировать адрес':'Скопировать команду'
  return `<div class="inspection-line"><b>${label}</b>${copy?`<button type="button" class="inspection-copy" aria-label="${title}" title="${title}">Копировать</button>`:''}<code>${esc(value)}</code></div>`
 }).join('')
 return `<details class="action-inspection" data-inspect="${key}"${open?' open':''}><summary>${icon('chevron-down',13)}<span class="inspection-preview cut">${esc(first.value)}</span>${count}<span class="inspection-expanded">Подробности</span></summary><div class="inspection-body">${body}${hidden}</div></details>`
}
document.addEventListener('click',async event=>{
 const summary=event.target.closest('.action-inspection summary')
 if(summary){
  const details=summary.parentElement
  requestAnimationFrame(()=>{
   const box=details.closest('.live-log,#agent-scroll'),row=details.closest('li')
   if(!details.open||!details.isConnected||!box||!row)return
   const frame=box.getBoundingClientRect(),area=row.getBoundingClientRect()
   const top=area.top-frame.top,bottom=area.bottom-frame.bottom
   if(bottom>0||top<0)box.scrollTop+=top<0||area.height>frame.height?top:bottom+6
   const chat=box.closest('.conversation')
   if(chat&&frame.bottom>chat.getBoundingClientRect().bottom)chat.scrollTop+=frame.bottom-chat.getBoundingClientRect().bottom+8
  })
  return
 }
 const button=event.target.closest('.action-inspection .inspection-copy')
 if(!button)return
 const value=button.parentElement.querySelector('code').textContent
 try{
  await navigator.clipboard.writeText(value)
  notice('Скопировано')
 }catch{notice('Не удалось скопировать. Выдели текст и скопируй вручную.')}
})
document.addEventListener('toggle',event=>{
 const target=event.target
 if(!target.matches?.('#live-feed .action-inspection'))return
 const seq=Number(target.dataset.inspect)
 const row=liveFeeds.get(task())?.rows.find(r=>r.seq===seq)
 const inspection=liveInspections.get(row)
 if(inspection)inspection.open=target.open
},true)
const liveTypes={
 comment:['message-square','Комментарий'],command:['terminal','Команда','Выполняется команда'],
 files:['file-diff','Изменение файлов','Изменяются файлы'],search:['search','Поиск','Поиск информации'],
 tool:['blocks','Вызов инструмента','Вызов инструмента'],agent:['bot','Агент','К работе подключается агент']
}
const liveStates={
 running:['loader-circle','В работе'],done:['check','Готово'],error:['circle-x','Ошибка'],
 paused:['circle-pause','Остановлено'],unknown:['circle-dashed','Результат не получен']
}
const liveClock=new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit',second:'2-digit'})
const liveText=s=>typeof s!=='string'?'':s.length>12000?s.slice(0,12000)+'…':s
function startLive(t,job){
 liveFeeds.set(t,{job,rows:[],changes:new Set(),serial:0,scroll:null})
}
// Retry notifications don't include a reliable deadline. Show elapsed time only.
function showRetry(t,job){
 if(task()!==t||live.get(t.id)!==job)return
 const el=$('#retry-wait')
 if(!el)return
 const retry=job.retry
 const hidden=!retry||!!job.cancelling||!!job.questions.size
 if(hidden!==el.hidden)el.hidden=hidden
 if(el.hidden)return
 const seconds=Math.max(0,Math.floor((Date.now()-retry.since)/1000))
 const elapsed=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0')
 el.textContent='Ожидание '+elapsed+' · '+(retry.kind==='capacity'
  ?'Пауза зависит от сервера. Если остановить задачу, «Авто» учтёт перегрузку при следующей отправке.'
  :'Можно дождаться соединения или остановить задачу.')
}
function setRetry(t,job,kind){
 if(!kind){
  if(job.retry)clearInterval(job.retry.timer)
  delete job.retry
  return
 }
 if(job.retry)job.retry.kind=kind
 else job.retry={kind,since:Date.now(),timer:setInterval(()=>showRetry(t,job),1000)}
}
function liveActionStatus(t,run){
 const active=liveFeeds.get(t)?.rows.findLast(row=>row.run===run&&row.state==='running'&&row.type!=='comment')
 return active?.text==='Создание изображения'?'Создаю изображение':active&&liveTypes[active.type][2]
}
function liveEvent(t,job,event){
 const feed=liveFeeds.get(t)
 if(!job||feed?.job!==job)return
 // Status already has a dedicated label. Older hosts only report completed
 // tests and file edits as observations, without a corresponding activity.
 const run=job.runId
 let {type,id,state,text,detail}=event
 if(event.kind==='observation'){
  type=event.activity==='tests'?'command':event.activity==='files'?'files':null
  const receipt=feed.receipt
  feed.receipt=null
  if(!type||(receipt?.run===run&&receipt?.type===type))return
  id=null;detail=null;state=event.test?.exit?'error':'done'
 }else if(event.kind!=='activity'||typeof id!=='string'||!id)return
 else feed.receipt=null
 if(type==='plan'){
  if(!Array.isArray(event.steps))return
  feed.plan=event.steps.slice(0,80).flatMap(s=>typeof s?.step==='string'&&s.step.trim()?
   [{step:liveText(s.step),status:s.status==='completed'?'completed':s.status==='inProgress'?'inProgress':'pending'}]:[])
  feed.planChanged=true
  return true
 }
 if(!Object.hasOwn(liveTypes,type)||!['running','done','error'].includes(state))return
 if(event.phase!=null&&event.phase!=='commentary')return
 let row=id&&feed.rows.find(r=>r.id===id&&r.run===run&&r.type===type)
 if(!row){
  if(type==='comment'&&!liveText(text).trim())return
  row={run,id,type,seq:++feed.serial,time:liveClock.format(new Date())}
  if(feed.rows.length===150)feed.changes.delete(feed.rows.shift())
  feed.rows.push(row)
 }
 // Commentary is a replacement, tool progress can update only the detail.
 row.state=state
 if(text==='Создание изображения'&&state==='running'){
  row.start??=Date.now()
  job.artTimer??=setInterval(()=>{
   if(task()===t)for(const clock of document.querySelectorAll('#live-feed .art-elapsed')){
    const secs=Math.max(0,Math.floor((Date.now()-Number(clock.dataset.start))/1000))
    clock.textContent=Math.floor(secs/60)+':'+String(secs%60).padStart(2,'0')
   }
   if(!feed.rows.some(r=>r.start&&r.state==='running')){
    clearInterval(job.artTimer);delete job.artTimer
   }
  },1000)
 }
 if(!t.private&&!t.portable&&(type==='command'||type==='search')&&event.inspection){
  liveInspections.set(row,{data:event.inspection,open:!!liveInspections.get(row)?.open})
 }
 if(Array.isArray(event.files))row.files=event.files.slice(0,20)
 if(event.operation)row.operation=event.operation
 row.text=type==='comment'?liveText(text)||'Комментарий недоступен':liveText(text)||row.text||liveTypes[type][1]
 if(type!=='comment'&&detail!=null)row.detail=liveText(detail)
 if(id&&state!=='running'&&(type==='command'||type==='files'))feed.receipt=row
 feed.changes.add(row)
 return true
}
function endLive(t,job){
 if(job.artTimer)clearInterval(job.artTimer)
 const feed=liveFeeds.get(t)
 if(!job||feed?.job!==job)return
 for(const row of feed.rows)if(row.state==='running')row.state=job.cancelling?'paused':'unknown'
 if(t.state!=='done'&&job.partial)feed.partial=job.partial
 feed.job=null
 feed.receipt=null
 feed.changes.clear()
}
function liveStep(s,active){
 const done=s.status==='completed',current=s.status==='inProgress'&&active
 const label=done?'Выполнено':current?'В работе':'Без отметки о завершении'
 return `<li class="${done?'checked':current?'running':'later'}">
  <span role="checkbox" aria-disabled="true" aria-checked="${done}" aria-label="${label}" title="${label}">
   ${icon(done?'check':current?'circle-dot':'square',15)}</span>${esc(s.step)}</li>`
}
function livePlan(feed){
 const steps=feed.plan
 if(!steps?.length)return ''
 return `<summary>${icon('list-checks',16)}План <small>${steps.filter(s=>s.status==='completed').length} из ${steps.length}</small>${icon('chevron-down',14)}</summary>
  <ol class="plan">${steps.map(s=>liveStep(s,!!feed.job)).join('')}</ol>`
}
function liveRow(row){
 const inspection=liveInspections.get(row)
 const image=row.type==='tool'&&row.text==='Создание изображения'
 const [symbol,label]=image?['image','Изображение']:liveTypes[row.type],[badge,state]=liveStates[row.state]
 return `<li class="live-row live-${row.type}${image?' generating':''}" data-seq="${row.seq}">
  <span class="live-kind" role="img" aria-label="${label}" title="${label}">${icon(symbol,16)}</span>
  <div>${esc(row.text)}${image&&row.state==='running'?' <span class="art-elapsed" data-start="'+row.start+'">0:00</span>':''}${row.detail?`<small>${esc(row.detail)}</small>`:''}${actionInspection(row.type,inspection?.data,row.seq,inspection?.open)}</div>
  <span class="state ${row.state==='running'?'active':row.state}" role="img" aria-label="${state}" title="${state}">${icon(badge,15)}</span>
  <time>${row.time}</time></li>`
}
// Reload the latest local answer on demand. Plans, commentary and unfinished
// text never enter this archive. There is no history IPC on startup or send.
function archivedAnswer(t){
 const m=t?.messages.at(-1)
 if(t?.state==='done'&&!t.private&&!t.portable&&!t.remote&&!m?.private&&
    m?.role==='assistant'&&m.runId&&!t.outdated?.['assistant:'+(t.messages.length-1)])return m
}
function archivedFeed(t){
 if(!archivedAnswer(t))return ''
 return `<details id="live-feed" class="live-archive"><summary>${icon('activity',16)}Ход работы · последний ответ${icon('chevron-down',15)}</summary><div class="archive-content" role="status"></div></details>`
}
document.addEventListener('toggle',async event=>{
 const root=event.target
 if(!root.isConnected||!root.matches?.('details.live-archive[open]'))return
 const target=root.querySelector('.archive-content')
 const t=task(),p=project(),message=archivedAnswer(t)
 if(!target||target.dataset.ready||!message||!p||live.has(t.id))return
 const current=()=>root.isConnected&&task()===t&&project()===p&&archivedAnswer(t)===message&&!live.has(t.id)
 const load=async offset=>{
  const result=await agentHistory({p},t.id,message.runId,offset)
  if(result.run?.task!==t.id||result.run?.runId!==message.runId||!Array.isArray(result.items))throw Error()
  return result
 }
 target.dataset.ready='loading'
 target.textContent='Загружаю действия…'
 try{
  let page=await load(0)
  if(!current())return
  if(page.total>page.items.length)page=await load(Math.max(0,page.total-150))
  if(!current())return
  const rows=page.items.slice(-150).flatMap((e,i)=>{
   if(!Object.hasOwn(liveTypes,e.type)||e.type==='comment')return []
   const paths=agentPathList(e).slice(0,6).join(', ')
   const row={seq:i+1,type:e.type,text:liveText(e.text),detail:[paths,liveText(e.detail)].filter(Boolean).join(' · '),
    state:Object.hasOwn(liveStates,e.state)?e.state:'unknown',time:agentTime(e.at)}
   if(e.inspection)liveInspections.set(row,{data:e.inspection})
   return [liveRow(row)]
  })
  const more=page.total>rows.length?`<button class="plain" data-do="agents-message:${t.messages.length-1}">Все действия · ${number(page.total)}</button>`:''
  target.innerHTML=rows.length?`<div class="live-log" tabindex="0" aria-label="Действия последнего ответа"><ol>${rows.join('')}</ol></div>${more}`:'В этом запуске нет сохранённых действий.'
  target.dataset.ready='done'
  const box=root.closest('.conversation')
  if(box&&root.open&&root.getBoundingClientRect().bottom>box.getBoundingClientRect().bottom)box.scrollTop=box.scrollHeight
 }catch{
  if(!current())return
  target.textContent='Не удалось загрузить журнал. Сверни и открой его ещё раз.'
  delete target.dataset.ready
 }
},true)
function liveView(t,job){
 const feed=liveFeeds.get(t)
 if(!feed&&!job)return archivedFeed(t)
 if(!feed||(feed.job!==job&&feed.job!=null))return ''
 const plan=livePlan(feed)
 const body=`<details class="live-plan" open ${plan?'':'hidden'}>${plan}</details>
  <div class="live-log" role="log" tabindex="0" aria-label="Действия и комментарии" ${feed.rows.length?'':'hidden'}>
   <ol>${feed.rows.map(liveRow).join('')}</ol></div>`
 if(!job){
  const trace=plan||feed.rows.length?`<details id="live-feed"><summary>${icon('activity',16)}Ход работы${icon('chevron-down',15)}</summary>${body}</details>`:''
  return trace+(feed.partial?`<section class="live-partial"><strong>Незавершённый ответ</strong><div>${esc(feed.partial)}</div></section>`:'')
 }
 return `<section id="live-feed" aria-label="Ход работы">
  <div class="live-head"><button class="agents-current" data-do="agents-task" title="Открыть действия агентов и файлы">${icon('activity',17)}<span>Ход работы</span>${icon('chevron-right',14)}</button><small class="cut">${esc(modelTitle(job.model))}</small>
   <button class="live-follow ib" title="К последнему действию" aria-label="К последнему действию" hidden>${icon('arrow-down',16)}</button>
   <button class="live-stop" data-do="stop" ${job.cancelling?'disabled':''}>${icon('square',12)}Остановить</button>
  </div>${body}</section>`
}
function updateFeed(t,job){
 const feed=liveFeeds.get(t)
 if(!job||feed?.job!==job||task()!==t)return
 const root=$('#live-feed')
 if(!root)return
 showRetry(t,job)
 const log=root.querySelector('.live-log'),follow=root.querySelector('.live-follow')
 const name=root.querySelector('.live-head small')
 if(name.textContent!==modelTitle(job.model))name.textContent=modelTitle(job.model)
 const stop=root.querySelector('.live-stop')
 if(stop.disabled!==!!job.cancelling)stop.disabled=!!job.cancelling
 if(!log.onscroll){
  // A full chat redraw (e.g. a question) already rendered all current rows.
  const box=root.closest('.conversation')
  box.onscroll=()=>{feed.reading=box.scrollHeight-box.scrollTop-box.clientHeight>60}
  log.onscroll=()=>{
   const atEnd=log.scrollHeight-log.scrollTop-log.clientHeight<24
   feed.scroll=atEnd?null:log.scrollTop
   follow.hidden=atEnd
  }
  follow.onclick=()=>{log.scrollTop=log.scrollHeight;log.focus({preventScroll:true})}
  log.scrollTop=feed.scroll??log.scrollHeight
  log.onscroll()
 }else{
  if(feed.planChanged){
   const plan=root.querySelector('.live-plan')
   plan.innerHTML=livePlan(feed)
   plan.hidden=!feed.plan.length
  }
  if(feed.changes.size){
   const list=log.querySelector('ol')
   const atEnd=log.scrollHeight-log.scrollTop-log.clientHeight<24
   for(const row of feed.changes){
    const node=list.querySelector('[data-seq="'+row.seq+'"]')
    if(node){
     const focus=node.contains(document.activeElement)?document.activeElement:null
     const inspection=liveInspections.get(row)
     const details=node.querySelector('.action-inspection')
     if(inspection&&details)inspection.open=details.open
     node.outerHTML=liveRow(row)
     if(focus){
      const next=list.querySelector('[data-seq="'+row.seq+'"]')
      const target=focus.matches('summary')?next.querySelector('summary'):next.querySelector('.inspection-copy')
      target?.focus({preventScroll:true})
     }
    }else list.insertAdjacentHTML('beforeend',liveRow(row))
   }
   while(list.childElementCount>feed.rows.length)list.firstElementChild.remove()
   log.hidden=false
   if(atEnd)log.scrollTop=log.scrollHeight
  }
 }
 feed.planChanged=false
 feed.changes.clear()
}
window.addEventListener('resize',()=>{
 const feed=liveFeeds.get(task()),log=$('#live-feed .live-log')
 if(!feed?.job||!log)return
 if(feed.scroll===null)log.scrollTop=log.scrollHeight
 const box=log.closest('.conversation')
 if(!feed.reading&&!feed.job.questions.size)box.scrollTop=box.scrollHeight
})
