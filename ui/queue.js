// Queued requests retain the access scope and orchestration mode chosen on submission.
const projectBusy=p=>p.tasks.some(t=>live.has(t.id))
function overlappingProject(p){
 const normalize=path=>{
  const clean=path.replaceAll('\\','/').replace(/\/+$/,'')+'/'
  return platform==='Windows'?clean.toLowerCase():clean
 }
 const path=normalize(p.cwd)
 return db.projects.find(other=>{
  if(p===other||(!projectBusy(other)&&!queued(other).length))return false
  const sibling=normalize(other.cwd)
  return sibling.startsWith(path)||path.startsWith(sibling)
 })
}
// A task can be running and have several later turns. Order the requests,
// not the task cards. Paused items require an explicit new submission.
function queued(p){
 const entries=[]
 for(const t of p.tasks){
  if(t.state==='queued'&&t.pending)entries.push({t,q:t.pending})
  for(const q of t.followups||[])if(!q.paused)entries.push({t,q})
 }
 return entries.sort((a,b)=>a.q.seq-b.q.seq)
}
const runKey=()=>crypto.randomUUID?.()||Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
function refreshBadges(){
 const count=inboxCount()
 for(const b of document.querySelectorAll('.inbox-badge')){
  b.textContent=count>99?'99+':count
  b.hidden=!count
 }
}
function inboxButton(side=false){
 return `<button data-do="inbox-open" aria-label="События" title="События" class="${side?'':'ib top-bell'}">${icon('bell',17)}${side?'События':''}<span class="count inbox-badge" hidden></span></button>`
}
const pendingPlans=new WeakMap(),pendingFiles=new WeakMap()
async function enqueue(p,t,text,prepared,files=[],followup=false){
 if(effective(t)==='full')throw Error('Полный доступ можно использовать только при ручном запуске.')
 db.queueSeq=(db.queueSeq||0)+1
 const q={seq:db.queueSeq,access:effective(t),mode:db.mode,text}
 if(files.length){
  pendingFiles.set(q,files)
  q.files=fileLabels(files)
 }
 if(prepared){q.reviewed=true;pendingPlans.set(q,prepared)}
 if(q.mode==='direct')q.choice=prepared?{id:prepared.id,effort:prepared.effort}:{...p.direct}
 if(followup){
  t.followups??=[]
  t.followups.push(q)
 }else{
  t.pending=q
  t.state='queued'
  delete t.error;delete t.outdated?.['error:0'];delete t.needsReview
 }
 record(t,'Добавлено в очередь · '+modeLabels[q.mode]+' · № '+q.seq)
 render(true)
 if(followup)$('#input')?.focus()
 await persist()
}
function holdQueue(p){
 for(const {t,q} of queued(p)){
  if(q===t.pending)t.state='paused'
  else q.paused=true
  record(t,'Очередь приостановлена · № '+q.seq)
 }
}
function advance(p){
 if(projectBusy(p))return
 const entry=queued(p)[0]
 if(!entry)return
 const {t,q}=entry
 const {access,mode,text}=q
 let prepared=pendingPlans.get(q)
 const files=pendingFiles.get(q)||[]
 const authorized=q.device
  ? access===q.device.access&&!full.has(t.id)&&phoneGrant(p,t,q.device)
  : linkAccess(access)&&access===effective(t)
 if(!authorized||(q.files?.length&&!files.length)||(q.reviewed&&!prepared)||!Object.hasOwn(modeLabels,mode)||account.auth!=='chatgpt'){
  holdQueue(p);render();persist().catch(()=>{});return
 }
 if(mode==='direct'){
  try{
   // A saved preview reserves the exact manual choice, not a fallback depth.
   if(prepared)directRoute(p,files,false,q.choice)
   else prepared=directPlan(p,t,{choice:q.choice,files},t.messages.length)
  }
  catch(e){holdQueue(p);notice(e.message);render();persist().catch(()=>{});return}
 }
 if(q===t.pending)delete t.pending
 else{
  removeFollowup(t,q)
  if(prepared)continuePlan(t,prepared)
 }
 execute(p,t,text,mode,false,prepared,files,q.device).catch(fail)
}
function queueCard(t){
 const q=t.pending
 const active=t.state==='queued'
 const pos=queued(project()).findIndex(entry=>entry.q===q)+1
 return `<section class="queue-card">
 <strong>${icon('clock-3')}${active?'В очереди · '+pos:'Запуск отложен'}</strong>
 <p>${esc(q.text)}${fileReceipt(q.files)}</p>${q.files?.length&&!pendingFiles.has(q)?'<small>После перезапуска прикрепи файлы заново.</small>':''}
 <small>${esc(modeLabels[q.mode])} · ${esc(accessLabels[q.access])}</small>
 <small>${active?'Запустится после предыдущей задачи этого проекта.':'Проверь запрос перед повторной отправкой.'}</small>
 <div class="end"><button class="plain" data-do="withdraw">${icon('pencil',15)}${active?'Снять с очереди':'Вернуть в поле ввода'}</button></div></section>`
}
async function withdraw(t,q=t?.pending){
 if(!q)return
 if(hasDraft(t.id))return notice('В поле есть черновик. Сначала отправь его или скопируй и очисти поле.')
 drafts.set(t.id,q.text)
 if(pendingFiles.has(q))setDraftFiles(t.id,pendingFiles.get(q))
 else if(q.files?.length)notice('Прикрепи файлы заново перед отправкой.')
 if(q.reviewed)reviewDrafts.add(t.id)
 if(q===t.pending){delete t.pending;t.state='paused'}
 else removeFollowup(t,q)
 db.mode=project().mode=q.mode
 if(q.choice)project().direct=q.choice
 record(t,'Запрос возвращён в поле ввода')
 render(true);$('#input')?.focus();await persist()
}
function questionEvent(p,t,job,event){
 const {kind,key}=event
 if(kind==='approval'){
  record(t,'Запрошено подтверждение на этом компьютере')
  inboxPush(p,t,'approval','Проверь системное окно на этом компьютере.').catch(fail)
  return true
 }
 if(kind==='question'){
  if(job.cancelling||job.questions.has(key))return true
  const fields=event.questions.map(q=>({...q,options:q.options||[],value:'',custom:''}))
  job.questions.set(key,{key,fields,sending:false})
  t.state='waiting';job.status='Нужен ответ';linkPulse=0
  record(t,'Агент задал вопрос')
  if(t.remote)notifyRemote(p,t)
  render(t===task())
  inboxPush(p,t,'question','Открой задачу, чтобы ответить.').catch(fail)
  return true
 }
 if(kind==='resolved'||kind==='answerError'){
  const group=job.questions.get(key)
  if(!group)return true
  if(kind==='answerError'){group.sending=false;group.error=event.text}
  else{
   job.questions.delete(key)
   record(t,'Вопрос закрыт')
   if(!job.questions.size){
    t.state='active';job.status=job.cancelling?'Останавливаю…':'Продолжаю работу'
    inboxRead(t.id)
   }
  }
  if(t.remote)notifyRemote(p,t)
  render(t===task());inboxRefresh();persist().catch(()=>{})
  return true
 }
 return false
}
function questionsView(job){
 if(!job.questions.size)return ''
 const group=job.questions.values().next().value
 const disabled=job.cancelling||group.sending?'disabled':''
 return `<section class="question-card" aria-label="Вопрос агента">
 <div class="q-head">${icon('message-square',16)}Вопрос агента${job.questions.size>1?' · ещё '+(job.questions.size-1):''}</div>
 ${group.fields.map((q,i)=>`<fieldset ${disabled}>
 <legend>${esc(q.question)}</legend>
 ${q.options.map((o,j)=>`<label class="q-choice"><input type="radio" name="choice-${i}" data-field="${i}" value="${j}" ${q.value===o.label?'checked':''}><span>${esc(o.label)}${o.description?'<small>'+esc(o.description)+'</small>':''}</span></label>`).join('')}
 ${!q.options.length||q.isOther?`<textarea data-field="${i}" rows="2" maxlength="4000" placeholder="Свой ответ" aria-label="${esc(q.header||q.question)}">${esc(q.custom)}</textarea>`:''}
 </fieldset>`).join('')}
 <small>Ответ уйдёт агенту в этой задаче. Не указывай пароли и ключи.</small>
 ${group.error?'<p role="alert">'+esc(group.error)+'</p>':''}
 <div class="end"><button class="plain" data-do="decline" ${disabled}>Пропустить</button><button class="primary" data-do="answer" ${disabled}>${group.sending?'Отправляю…':'Ответить'}${icon('arrow-up',14)}</button></div>
 </section>`
}
document.addEventListener('input',e=>{
 const field=e.target
 if(!field.matches('.question-card [data-field]'))return
 const job=live.get(activeId()), group=job?.questions.values().next().value
 if(!group||group.sending)return
 const q=group.fields[field.dataset.field]
 group.error=''
 field.closest('.question-card').querySelector('[role=alert]')?.remove()
 if(field.tagName==='TEXTAREA'){
  q.value='';q.custom=field.value
  for(const radio of field.closest('fieldset').querySelectorAll('input'))radio.checked=false
 }else{
  q.value=q.options[Number(field.value)].label;q.custom=''
  const box=field.closest('fieldset').querySelector('textarea')
  if(box)box.value=''
 }
})
async function answerQuestion(p,t,decline){
 const job=live.get(t?.id), group=job?.questions.values().next().value
 if(!group||group.sending||job.cancelling)return
 const answers=Object.fromEntries(group.fields.map(q=>[q.id,q.value||q.custom.trim()]))
 if(!decline&&Object.values(answers).some(v=>!v)){
  group.error='Ответь на каждый вопрос или пропусти запрос.'
  render(true);return
 }
 group.sending=true;group.error='';render(true)
 const answer=decline?{key:group.key,decline:true}:{key:group.key,answers}
 try{await invoke('answer_question',{cwd:p.cwd,id:t.id,runId:job.runId,answer})}
 catch(e){
  if(job.questions.has(group.key)&&live.get(t.id)===job){
   group.sending=false;group.error=String(e);render(t===task())
   if(t.remote)notifyRemote(p,t)
  }
 }
}
async function showRuns(p,t){
 if(!t)return
 const {items,total}=await invoke('run_log',{cwd:p.cwd,task:t.id})
 if(task()!==t||!modal.open)return
 const labels={analysis:'Анализ',work:'Исполнитель',verify:'Проверка',review:'Ревью',assistant:'Ответ'}
 const rows=items.map(e=>{
  const stage=e.step?'Этап '+e.step+' · '+(labels[e.role]||'Агент')+' · ':''
  const test=e.exit==null?'Без кода завершения':e.exit===0?(e.direct?'Успешно':'Команда завершена · результат теста не подтверждён'):'Код выхода '+e.exit
  const name=e.kind==='test'?'Проверка · '+test:e.kind==='answer'?'Получен ответ':stage+(statuses[e.state]||'Событие')
  const details=[new Date(e.at).toLocaleString('ru-RU'),e.remote?'Удалённо':'Локально',e.seq?'Очередь № '+e.seq:'',
   e.interrupted?'Прервано':'',(e.runId||e.launchId||'').slice(0,8)].filter(Boolean)
  return pair(esc(name),esc(details.join(' · ')))
 })
 popup('История запусков · '+t.id,paragraph(total?'Последние события · '+items.length+' из '+total:'События появятся при следующем запуске.')+rows.join('')+option('log','К журналу','','arrow-left'))
}
