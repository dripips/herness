let contextView
function contextActive(v){
 return v&&contextView===v&&modal.open&&v.panel.isConnected
}
modal.addEventListener('close',()=>{
 if(!contextView||modal.open)return
 clearTimeout(contextView.timer)
 contextView.job.cancelling=true
 contextView.panel.replaceChildren()
 contextView=null
})
async function openContext(submission){
 const {p,t,text,mode,reviewOnly}=submission
 popup('Контекст запроса','<div id="ctx-panel"><div class="ctx-loading">'+icon('loader-circle')+'Подбираю материалы проекта…</div></div>',true)
 modal.classList.add('context-modal')
 const v=contextView={...submission,panel:$('#ctx-panel'),job:{preview:true,files:submission.files,computer:!!submission.computer},review:!!reviewOnly,raw:false}
 try{
  const plan=await collectPlan(p,t,text,mode,v.job,t.messages.length,reviewOnly)
  if(!contextActive(v))return
  v.plan=plan
  if(mode==='team'){plan.team=teamSnapshot(v);plan.reviewer=null}
  if(plan.team)v.stepIndex=null
  plan.always=!!p.previewContext
  plan.originalChars=characters(materialize(p,t,plan,text,false).prompt)
  if(plan.reviewer)v.reviewChars=characters(materialize(p,t,plan,text,true).prompt)
  drawContext(v)
 }catch(e){if(contextActive(v))fail(e)}
}
function visibleContextItem(i,v){
 if(i.kind==='archive'||i.kind==='transfer')return i.handoff||usesArchive(v.plan,v.review)
 return !v.review||!['file','snippet'].includes(i.kind)
}
function contextSources(v){
 const {plan,p,review}=v
 const {items}=plan
 const group=(kind,title,symbol)=>{
  const rows=items.filter(i=>i.kind===kind&&visibleContextItem(i,v))
  if(!rows.length)return ''
  return `<section class="ctx-group"><h3>${icon(symbol,15)}${title}<span>${rows.filter(i=>i.on).length} из ${rows.length}</span></h3>
   <div class="ctx-rows ${kind==='skill'?'ctx-skills':''}">${rows.map(i=>contextRow(i,plan)).join('')}</div></section>`
 }
 const missing=missingLookup(v.t,plan,review)
 const lookupBlockedNow=lookupBlocked(plan)||missing
 const settings=((plan.thread||v.followup)&&!review&&!plan.computer?`<label class="ctx-setting">
  <input type="checkbox" id="ctx-fresh" ${plan.fresh?'checked':''}><span>Начать новую сессию Codex
  <small>${plan.fresh?'В этой задаче сохранится вся переписка. Выбери сообщения для новой сессии ниже.':v.followup?'После предыдущих ответов Codex продолжит сессию этой задачи.':'Сейчас Codex продолжит прошлую сессию. Объём её истории неизвестен.'}</small></span></label>`:'')
 const lookup=plan.lookup?`<label class="ctx-setting">
  <input type="checkbox" id="ctx-lookup" ${plan.allowLookup&&!lookupBlockedNow?'checked':''} ${lookupBlockedNow?'disabled':''}>
  <span>Разрешить агенту искать в памяти проекта<small>${lookupBlocked(plan)?'Снятые отметки отключили поиск на весь запуск.':missing?'Эта сессия создана без поиска. Чтобы его подключить, начни новую сессию.':'Агент сможет запросить дополнительные материалы по ходу работы.'}</small></span></label>`:''
 const groups=group('archive','История задачи','history')+group('transfer','Перенос','monitor-smartphone')+
  group('memory',plan.recent?'Недавние результаты':'Из других задач','messages-square')+
  group('note','Заметки проекта','bookmark')+group('file','Файлы и связи · Graphify','network')+group('skill','Навыки','blocks')
 return `<div class="ctx-summary">${esc(v.text)}${fileReceipt(plan.files)}</div>
  ${attachmentWarning(plan.files)}${settings}
  ${plan.direct?'':v.skillMessage?`<p class="skill-success" role="status">${icon('circle-check',16)}${esc(v.skillMessage)}</p>`:suggestion(p,v.text,v.t)}
  ${plan.searchFailed?'<p class="ctx-warning">Поиск по истории недоступен. Проверь выбранные материалы.</p>':''}
  ${groups||'<p class="ctx-info">Дополнительных материалов для этого запроса нет.</p>'}
  ${lookup}
  <p class="ctx-info">Отметки управляют тем, что Herness добавит к запросу. У Codex остаётся доступ к файлам и навыкам в рамках выбранных прав.${!p.previewContext?' Состав можно менять перед каждой отправкой.':''}</p>`
}
function contextRow(i,plan){
 const {kind,value,on,pinned}=i
 let title='',description='',extra='',suffix=''
 switch(kind){
  case 'skill':
   title=value
   if(!on&&plan.items.filter(s=>s.kind==='skill'&&s.on).length>=5)description='Сначала сними отметку с одного из пяти навыков.'
   break
  case 'note':[title,description]=value;break
  case 'memory':{
   const [id,type,,time,excerpt]=value
   title=id+' · '+(i.ref.outcome?'Итог':types[type]||type)
   suffix=[i.ref.semantic?'По смыслу':'',time].filter(Boolean).join(' · ')
   description=excerpt;break
  }
  case 'archive':
   title=i.review?'Ревью':types[value[0]]||value[0]
   suffix=i.time;description=value[1];break
  case 'transfer':title='Сводка и состояние Git';description=JSON.stringify(value);break
  case 'file':{
   const n=i.nodes.find(n=>n.line)||i.nodes[0]
   const index=plan.items.filter(item=>item.kind==='file').indexOf(i)
   title=value
   description=i.nodes.map(location=>location.label+(location.line?' · строка '+location.line:'')).join(', ')
   const snippet=plan.items.find(s=>s.parent===i)
   if(n.line&&!snippet)suffix=`<button class="ctx-code" data-do="ctx-snippet:${index}" ${!on||i.loading?'disabled':''}>${icon('code-xml',15)}${i.loading?'Читаю…':'Показать код'}</button>`
   const hidden=new Set(plan.items.filter(f=>f.kind==='file'&&!f.on).map(f=>f.value))
   const links=i.nodes.flatMap(n=>graphEntry(n,hidden)[2])
   if(on&&links.length)extra=`<div class="ctx-links">
    <label><input type="checkbox" data-links="${plan.items.indexOf(i)}" ${i.links?'checked':''}>Связи</label>
    <span>${links.map(([dir,,name,path])=>`<span title="${esc(path)}">${dir==='in'?'←':'→'} ${esc(name)}</span>`).join(' ')}</span></div>`
   if(i.error)extra+=`<p role="alert" class="ctx-warning">${esc(i.error)}</p>`
   if(snippet&&on)extra+=contextRow(snippet,plan)
   break
  }
  case 'snippet':title='Добавить строки '+value.start+'–'+value.end;description=value.text;break
 }
 const id=plan.items.indexOf(i)
 const detail=kind==='snippet'?`<pre>${esc(description)}</pre>`:description?`<span class="ctx-excerpt">${esc(description)}</span>`:''
 return `<div class="ctx-entry"><div class="ctx-item" data-kind="${kind}">
  <label><input data-ctx="${id}" type="checkbox" ${on?'checked':''} ${kind==='skill'&&description?'disabled':''}><span class="ctx-copy">
  <span class="ctx-line"><strong>${esc(title)}</strong>${pinned?icon('pin',13):''}${kind!=='file'&&suffix?'<small>'+esc(suffix)+'</small>':''}</span>${detail}</span></label>
  ${kind==='file'?suffix:''}</div>${extra}</div>`
}
function contextAgent(v,review){
 const id=review?v.plan.reviewer:v.plan.id
 if(!id||!review&&v.plan.reviewOnly)return ''
 return `<button data-do="ctx-${review?'review':'main'}" aria-pressed="${review===v.review}">
 ${mark(sym(id),21)}<span>${review?'Ревьюер':'Исполнитель'}<small>${esc(modelTitle(id))}</small></span></button>`
}
function drawContext(v,resetScroll=false){
 const {p,t,plan,review,raw,panel,text}=v
 if(plan.team){
  $('#modal-heading').textContent=v.stepIndex==null?'План команды':'Контекст этапа · '+plan.team.steps[v.stepIndex].title
  if(v.stepIndex==null)return drawTeam(v)
  v.review=!teamContext(v).primary
 }
 const scroll=resetScroll?0:$('#ctx-scroll')?.scrollTop||0
 const active=document.activeElement
 const focus=active.dataset.ctx?'[data-ctx="'+active.dataset.ctx+'"]':
  active.dataset.links?'[data-links="'+active.dataset.links+'"]':
  active.id?.startsWith('ctx-')?'#'+active.id:
  active.dataset.do?.startsWith('ctx-')?'[data-do="'+CSS.escape(active.dataset.do)+'"]':null
 const main=materialize(p,t,plan,text,false)
 const check=plan.reviewer&&materialize(p,t,plan,text,true)
 const sent=plan.team?teamContext(v):review?check:main
 const chars=characters(sent.prompt)
 const difference=plan.team?0:(review?v.reviewChars:plan.originalChars)-chars
 const oversize=plan.team?!fitsRequest(sent.prompt):(!plan.reviewOnly&&!fitsRequest(main.prompt))||(check&&!fitsRequest(check.prompt))
 const queuedRun=!plan.reviewOnly&&(projectBusy(p)||queued(p).length>0)
 const roleHint=plan.team?accessLabels[sent.access]+' · '+modelTitle(plan.team.steps[v.stepIndex].model):review?(plan.reviewOnly?'Только чтение':'Без будущего ответа исполнителя и фрагментов Graphify'):accessLabels[v.access]+(sent.thread||v.followup&&!plan.fresh?' · продолжение сессии':' · новая сессия')
 const message=plan.files?.length?'Вложения получит каждый участник. Изображения в оценку токенов не входят.':plan.team?'Отметки общие для команды. При запуске добавятся краткие итоги предыдущих этапов.':review&& !plan.reviewOnly?'При запуске добавится ответ исполнителя, до 2 400 символов.':'Служебные данные Codex, история сессии, содержимое навыков и ответ не учтены.'
 panel.innerHTML=`<div class="ctx-top">
  <div class="ctx-meta">${esc(p.name)} <span>·</span> ${esc(t.id)} <span>·</span> ${esc(roleHint)}${!plan.team&&!review&&v.mode==='auto'?' · '+esc(depthTitle(plan.effort))+' глубина':''}</div>
  ${plan.computer?`<div class="ctx-computer">${icon('mouse-pointer-click',15)}${review?'У ревьюера нет управления компьютером.':'Компьютер и браузер · отдельная сессия · каждый шаг с подтверждением'}</div>`:''}
  ${v.followup&&!plan.fresh&&!review&&raw?'<div class="ctx-info">Предпросмотр не включает будущие ответы. При запуске история загрузится из сессии этой задачи.</div>':''}
  <div class="ctx-head">
   <div class="ctx-agents">${plan.team?'<button data-do="team-edit">'+icon('chevron-left',16)+'К плану</button>':contextAgent(v,false)+contextAgent(v,true)}</div>
   <div class="ctx-budget"><strong>≈ <span id="ctx-size">…</span> токенов</strong><small><span id="ctx-chars">${number(chars)}</span> симв.${difference>0?` <b>−${number(difference)}</b>`:''}</small></div>
  </div>
  <div class="ctx-estimate">${icon('info',14)}<span title="Оценка текста Herness по o200k_base. Не показывает расход подписки.">${message}</span></div>
  <div class="ctx-tools">
   <button data-do="ctx-prompt" aria-pressed="${raw}">${icon(raw?'list-checks':'code-xml',16)}${raw?'К материалам':'Текст запроса'}</button>
   <button data-do="ctx-trim" title="Оставить закреплённое, до двух последних реплик и по одному совпадению в каждой группе">${icon('list-filter',15)}Сократить</button>
   <button data-do="ctx-only" title="Новая сессия без дополнительных материалов и поиска в памяти">${plan.files?.length?'Запрос и вложения':'Только запрос'}</button>
   <button data-do="ctx-reset" title="Вернуть автоматический подбор">${icon('rotate-ccw',14)}Сбросить</button>
  </div></div>
  <div id="ctx-scroll">${raw?'<pre id="ctx-raw"></pre>':contextSources(v)}</div>
  ${oversize?'<div class="ctx-warning" role="alert">Запрос превышает 256 000 байт. Уменьши контекст перед отправкой.</div>':''}
  <div class="ctx-footer">
   ${plan.team?'<button class="primary" data-do="team-edit">Вернуться к плану</button>':`<label><input id="ctx-always" type="checkbox" ${plan.always?'checked':''}>Всегда показывать в этом проекте</label>
   <button class="plain" data-do="ctx-back">Назад</button>
   <button class="primary" data-do="ctx-send" ${oversize?'disabled':''}>${plan.reviewOnly?'Проверить':queuedRun?'В очередь':'Отправить'}${icon(queuedRun?'clock-3':'arrow-up',15)}</button>`}
  </div>`
 if(raw)$('#ctx-raw').textContent=sent.prompt
 $('#ctx-scroll').scrollTop=scroll
 if(focus)panel.querySelector(focus)?.focus({preventScroll:true})
 estimateContext(v,sent.prompt)
}
function estimateContext(v,text){
 clearTimeout(v.timer)
 const field=$('#ctx-size')
 if(v.plan.estimate?.prompt===text){field.textContent=number(v.plan.estimate.tokens);return}
 v.timer=setTimeout(async()=>{
  let tokens
  try{
   tokens=await invoke('estimate_tokens',{text})
   if(!Number.isSafeInteger(tokens))throw Error()
  }catch{
   if(field.isConnected){
    field.closest('strong').textContent='Нет оценки токенов'
   }
   return
  }
  if(!contextActive(v)||!field.isConnected)return
  field.textContent=number(tokens)
  if(!v.review)v.plan.estimate={prompt:text,tokens}
 },60)
}
function changeContext(e){
 const v=contextView
 if(!contextActive(v)||!v.plan||!v.panel.contains(e.target))return
 const {plan}=v,box=e.target
 if(box.id==='ctx-always'){plan.always=box.checked;return}
 if(box.id==='ctx-fresh')plan.fresh=box.checked
 else if(box.id==='ctx-lookup')plan.allowLookup=box.checked
 else if(box.dataset.links!=null)plan.items[box.dataset.links].links=box.checked
 else if(box.dataset.ctx!=null){
  const item=plan.items[box.dataset.ctx]
  item.on=box.checked
  if(item.kind==='skill')v.skillMessage=''
  if(!item.on)for(const child of plan.items)if(child.parent===item)child.on=false
 }else return
 drawContext(v)
}
document.addEventListener('change',changeContext)
function trimContext(plan){
 const kept=new Set(plan.items.filter(i=>i.on&&i.pinned).map(i=>i.kind))
 for(const i of plan.items){
  if(!i.on||i.pinned||i.kind==='archive'||i.kind==='transfer')continue
  if(kept.has(i.kind)||i.kind==='snippet')i.on=false
  kept.add(i.kind)
 }
 for(const i of plan.items.filter(i=>i.on&&i.kind==='archive').slice(0,-2))i.on=false
}
async function contextAction(cmd,arg){
 const v=contextView
 if(!contextActive(v)||!v.plan||v.sending)return
 const {plan,p}=v
 switch(cmd){
  case 'ctx-back':dismiss();$('#input')?.focus();return
  case 'ctx-send':
   if(plan.team&&teamProblem(plan.team,v.access))return teamCheck(v)
   v.sending=true
   return commitSubmission(v,plan)
  case 'ctx-review':case 'ctx-main':v.review=cmd==='ctx-review';break
  case 'ctx-prompt':v.raw=!v.raw;break
  case 'ctx-reset':{
   v.skillMessage=''
   let skills=0
   plan.allowLookup=plan.lookup;plan.fresh=!!plan.computer
   for(const i of plan.items){
    i.on=i.kind!=='snippet'&&(i.kind!=='skill'||++skills<=5)
    if(i.kind==='file')i.links=true
   }
   break
  }
  case 'ctx-only':
   v.skillMessage=''
   plan.allowLookup=false;plan.fresh=true
   for(const i of plan.items)i.on=false
   break
  case 'ctx-trim':v.skillMessage='';trimContext(plan);break
  case 'ctx-snippet':{
   const file=plan.items.filter(i=>i.kind==='file')[Number(arg)]
   const node=file?.nodes.find(n=>n.line)
   if(!node||file.loading||!file.on||plan.items.some(i=>i.parent===file))return
   file.loading=true;file.error='';drawContext(v)
   try{
    const value=await fetchSnippet(p,node)
    if(!contextActive(v)||v.sending)return
    plan.items.push({kind:'snippet',node,parent:file,value,on:false})
   }catch(e){file.error=String(e)}
   finally{file.loading=false}
   if(contextActive(v))drawContext(v)
   return
  }
 }
 drawContext(v,true)
}
function contextRoute(last){
 if(!last.chars&&!last.reviewChars)return ''
 const lines=[]
 if(last.chars)lines.push('Исполнитель · '+number(last.chars)+' симв.'+(last.estimate?' · ≈ '+number(last.estimate)+' токенов':''))
 if(last.reviewChars)lines.push('Ревьюер · '+number(last.reviewChars)+' симв.')
 if(last.savedChars)lines.push('Сокращено на '+number(last.savedChars)+' симв. относительно автоподбора')
 if(last.snippets)lines.push('Фрагменты кода · '+last.snippets)
 lines.push('Поиск в памяти · '+(last.lookup?'разрешён':'выключен'))
 if(last.reviewLookup!=null&&last.reviewLookup!==last.lookup)lines.push('Поиск при ревью · '+(last.reviewLookup?'разрешён':'выключен'))
 return pair('Текст Herness',lines.join('<br>'))
}
