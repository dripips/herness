let view='chat',folded=false,hideRight=false,panel='',collapsed=false
const cardState=s=>`<span class="state ${s}">${icon({queued:'clock-3',waiting:'message-square',active:'loader-circle',paused:'circle-pause',error:'circle-x',done:'circle-check'}[s],15)}</span>`
const nodeButton=(id,cmd,label)=>`<button data-do="${cmd}"><span class="gem ${sym(id)}">${mark(sym(id),24)}</span><strong class="cut">${esc(modelTitle(id).replace('GPT ',''))}</strong>${label?'<small>'+label+'</small>':''}</button>`
const formatReply=text=>DOMPurify.sanitize(marked.parse(text,{gfm:true,breaks:true}),{
 ALLOWED_TAGS:['p','br','b','i','strong','em','ul','li','ol','code','pre','blockquote','h1','h2','h3','h4','kbd','table','thead','tbody','th','tr','td','s','hr'],ALLOWED_ATTR:[]
})
function sidebar(p){
 const disabled=p?'':'disabled'
 return `<aside class="left ${panel==='left'?'reveal':''}">
 <header><strong>${mark('logo',30)}Herness<small class="app-version">${esc(appVersion)}</small></strong>${ib('left','panel-left','Свернуть меню')}</header>
 <nav><button data-do="${p?'new':'folder'}" class="new">${icon('plus',18)}${p?'Новая задача':'Открыть проект'}<kbd>${platform==='macOS'?'⌘':'Ctrl'} ${p?'N':'O'}</kbd></button>
 <button data-do="search" ${disabled}>${icon('search')}Поиск<kbd>${platform==='macOS'?'⌘':'Ctrl'} K</kbd></button>
 <button data-do="workbench" ${disabled}>${icon('folder-tree')}Редактор${deskMarker(p)}<kbd>${platform==='macOS'?'⌘':'Ctrl'} P</kbd></button>
 <button data-do="workbench:console" class="${parkedDesks.get(p)?.running()?'desk-busy':''}" ${disabled}>${icon('square-terminal')}Терминал<kbd>Ctrl &#96;</kbd></button>
 <button data-do="servers" ${disabled}>${icon('server')}Серверы</button>
 <button data-do="agents" ${disabled}>${icon('bot')}Агенты</button>
 ${inboxButton(true)}
 <button data-do="memory" ${disabled}>${icon('brain')}Память проекта</button>
 <button data-do="skills" ${disabled}>${icon('blocks')}Навыки</button>
 <button data-do="insights" ${disabled}>${icon('chart-no-axes-combined')}Сводка</button>
 <button data-do="link-open">${icon('monitor-play')}Компьютеры<span id="link-badge" class="count" hidden></span></button>
 <button data-do="portable-open" ${disabled}>${icon('monitor-smartphone')}Между компьютерами</button></nav>
 ${live.size?`<button class="all-runs" data-do="active-runs">${icon('activity')}В работе <b>${live.size}</b>${icon('chevron-right',14)}</button>`:''}
 <section class="tree">
 <div class="section-label">Проекты${ib('folder','plus','Добавить проект')}</div>
 ${db.projects.map(r=>`<button data-do="project:${r.id}" title="${esc(r.cwd)}" class="project ${r===p?'current':''}"><span class="picon pBS">${icon('box',16)}</span><strong class="cut">${esc(r.name)}</strong>${icon(r===p&&!collapsed?'chevron-down':'chevron-right',15)}</button>
 ${r!==p||collapsed?'':`<div class="nested"></div>`}`).join('')||'<small class="no-projects">Папок пока нет</small>'}
 </section>
 <div class="foot"><button data-do="about">${icon('circle-help')}Как устроено</button>
 <button data-do="account" class="account"><span class="avatar">${icon('terminal',18)}</span><span id="connection">${connection()}</span>${icon('settings',17)}</button></div></aside>`
}
function paintTasks(p){
 const side=$('.left'),list=side.querySelector('.nested')
 const count=p.tasks.filter(t=>live.has(t.id)).length
 const badge=side.querySelector('.agents-count')
 if(!count)badge?.remove()
 else if(badge)badge.textContent=count
 else side.querySelector('[data-do="agents"]').insertAdjacentHTML('beforeend',`<span class="count agents-count">${count}</span>`)
 if(!list)return
 const tasks=p.tasks.map(t=>`<button class="${p.sel===t.id&&view==='chat'?'selected':''}" title="${esc(t.title)}" data-do="task:${t.id}">${cardState(displayState(t))}<span class="cut">${esc(t.title)}</span>${t.followups?.length?`<span class="count" title="Следующие сообщения">${t.followups.length}</span>`:''}</button>`)
 const previous=mountedChat?.tasks
 if(!previous||list.childElementCount!==tasks.length)list.innerHTML=tasks.join('')
 else tasks.forEach((html,i)=>{if(html!==previous[i])list.children[i].outerHTML=html})
 if(mountedChat)mountedChat.tasks=tasks
}
function connection(){
 return account.auth==='chatgpt'?'ChatGPT · Codex':reporting?'Подключение…':account.error?'Codex недоступен':'Нужен вход'
}
function desktopHeader(p,t){
 return `<header class="top">${ib('left','panel-left','Открыть меню','open-left')}
 <div class="crumb"><button class="cut" title="${esc(p?.cwd)}" data-do="${p?'projects':'folder'}">${esc(p?.name||'Рабочее пространство')}</button>${p?`<span>/</span><button class="cut" data-do="search">${view==='board'?'Задачи':t?.id||'Новая задача'}${icon('chevron-down',14)}</button>`:''}</div>
 <div class="tools">${computerStop()}${inboxButton()}${p?`<button class="machine" title="${esc(deviceName())} · ${platform}" data-do="inbox-settings">${icon(platform==='macOS'?'laptop':'monitor',16)}<span class="cut">${esc(deviceName())}</span>${icon('chevron-down',13)}</button>
 <div class="seg">${[['chat','message-square','Чат'],['board','columns-3','Доска']].map(([key,i,name])=>`<button title="${name}" aria-label="${name}" data-do="${key}" aria-pressed="${view===key}">${icon(i,15)}<span>${name}</span></button>`).join('')}</div>
 ${view==='chat'?ib('right','panel-right','Показать или скрыть агентов','panel-btn'):''}`:`<button class="machine" data-do="account">${icon('laptop',16)}${platform}</button>`}</div></header>`
}
function quota(){
 const l=account.limits,left=teamRemaining(account)
 const secondary=Number.isFinite(l?.secondaryUsedPercent)&&l.secondaryUsedPercent>l.usedPercent
 return `<button data-do="account"><span class="row"><strong>Лимит подписки</strong>${icon('info',15)}</span>
 ${l?`<span class="row small">${secondary?'Меньший остаток':l.windowDurationMins===10080?'Остаток на неделю':'Доступно'}<b>${left}%</b></span><span class="meter"><i style="width:${left}%"></i></span>
 <span class="small reset">${icon('rotate-ccw',13)}${secondary?'По двум лимитам Codex':l.resetsAt?'Сброс '+new Date(l.resetsAt*1000).toLocaleString('ru-RU',{day:'numeric', month:'short',hour:'2-digit', minute:'2-digit'}):'По данным Codex'}</span>`:`<span class="row small">${account.auth==='chatgpt'?'Нет данных о лимите':connection()}</span>`}${limitStamp()?'<span class="small stamp">'+esc(limitStamp())+'</span>':''}</button>`
}
function refreshConnection(){
 refreshAuto()
 if($('#connection'))$('#connection').textContent=connection()
 if($('#quota'))$('#quota').innerHTML=quota()
 if(modal.open&&$('#account-body'))accountDialog()
}
function routeGraph(route,state,preview=false){
 if(route?.direct||!route&&db.mode==='direct')return '<button class="agents-shortcut" data-do="modeSet:direct">'+icon('terminal',17)+esc(modelTitle(route?.id||project()?.direct?.id))+' · '+esc(depthTitle(route?.effort||project()?.direct?.effort)||'')+'</button>'
 if(route?.team)return '<div class="auto-team">'+route.team.steps.map(s=>'<div>'+mark(sym(s.model),16)+esc(s.title)+'<small>'+esc(modelTitle(s.model))+'</small></div>').join('')+'</div>'
 const agents=route?[route.id,route.reviewer].filter(Boolean):[]
 return `<div class="graph ${state||''}"><button data-do="mode" class="boss">${mark('lead',22)}Оркестратор</button>
 ${agents.length?`<svg class="paths" viewBox="0 0 100 50" preserveAspectRatio="none" aria-hidden="true"><path d="${agents.length===1?'M50 0V50':'M50 0V25H25V50 M50 25H75V50'}"/></svg><div class="nodes">${agents.map((id,i)=>nodeButton(id,preview?'mode':'route',preview?(i?'Ревью':'Исполнитель'):'')).join('')}</div>`:'<div class="solo">Выберет модель по задаче</div>'}</div>`
}
function inspector(p,t){
 const last=t?.last
 return `<aside class="right ${panel==='right'?'reveal':''}" aria-label="Детали задачи">
 <div class="group"><div class="section-title"><h2>Агенты</h2><button class="all" data-do="mode">${modeLabels[db.mode]} ${icon('chevron-right',14)}</button>${ib('right','x','Закрыть панель','mobile-close')}</div>
 ${t?.team?teamProgress(t):'<div id="route-graph">'+routeGraph(last,t?.state)+'</div>'}
 ${last?`<button class="activity" data-do="route">${cardState(displayState(t))}<span class="cut">${esc(last.why)}</span>${icon('chevron-right',15)}</button>`:''}
 <button class="agents-shortcut" data-do="${t?'agents-task':'agents'}">${icon('history',16)}${t?'История агентов':'Все запуски'}${icon('chevron-right',14)}</button></div>
 <div class="group context"><button data-do="changes">${icon('git-compare-arrows')}Изменения и MR<span></span>${icon('chevron-right',15)}</button><h2>Контекст ${t?'задачи':'проекта'}</h2>
 ${[['memory','brain','Память проекта',t?.last?.sources?.refs?.length||''],['mem-graph','network','Graphify',esc(graphLabel(p))],['skills','blocks','Навыки',last?.skills?.length??''],['log','terminal','Журнал действий','']].map(([a,i,l,n])=>`<button data-do="${a}">${icon(i)}${l}<span ${a==='mem-graph'?'id="graph-status"':''}>${n}</span>${icon('chevron-right',15)}</button>`).join('')}</div>
 <div class="group context hardware-section"><h2>Выполнение</h2><button data-do="access">${icon('shield')}${accessLabels[effective()]}<span></span>${icon('chevron-right',15)}</button><button data-do="portable-open">${icon('monitor-play')}Передача и проверки<span></span>${icon('chevron-right',15)}</button></div>
 <div id="quota" class="group quota">${quota()}</div></aside>`
}
function welcome(){
 return `<section class="welcome">${mark('logo',64)}<h1>Открой свой проект</h1>
 <p>Выбери папку с кодом. Для каждой задачи Herness создаст отдельный диалог с Codex.</p>
 <button class="primary" data-do="folder">${icon('folder-open',19)}Выбрать папку</button>
 <button class="all" data-do="about">Как устроены память и доступ ${icon('chevron-right',14)}</button></section>`
}
const examples=['Покажи структуру проекта и команды для запуска','Проверь последние изменения в коде','Найди, какие сценарии стоит покрыть тестами']
function blank(p){
 return `<div class="empty">${mark('lead',46)}<h1>Что делаем в ${esc(p.name)}?</h1><p>Новая задача получит правила проекта и подходящие заметки.</p>${examples.map((s,i)=>`<button data-do="suggest:${i}">${icon(['folder-git-2','git-branch','list-checks'][i])}<span>${s}</span>${icon('arrow-up-right',15)}</button>`).join('')}</div>`
}
function threadHeading(t){
 const warning=checkFailed(t)
 return `<div class="heading"><h1>${esc(t.title)}</h1>${warning?`<span class="status waiting">${icon('circle-x',14)} Ошибка проверки</span>`:`<span class="status ${t.state}">${cardState(displayState(t))} ${displayLabel(t)}</span>`}${ib('more','ellipsis','Действия с задачей')}</div>
 ${t.remote?`<div class="hint">${icon('monitor-play',14)} От ${esc(t.remote.name)} · ${accessLabels[t.remote.access]} · ${t.remote.closed?'удалённый запуск завершён':t.remote.progress?'передаются ход работы, вопросы и итог':'передаются вопросы и итог'}</div>`:''}
 ${t.team?'<button class="all" data-do="team-results">'+icon('list-checks',14)+'Этапы команды</button>':''}`
}
function threadTail(t){
 const job=live.get(t.id)
 return `${t.offerChanges&&!job&&t.state==='done'?'<button class="git-offer" data-do="changes">'+icon('git-pull-request',16)+'Посмотреть изменения и подготовить MR'+icon('chevron-right',14)+'</button>':''}${liveView(t,job)}
 ${job?`<div class="agent-name">${mark(sym(job.model),24)}<span id="job-label">${esc(job.status)}</span>${cardState(displayState(t))}</div><div id="retry-wait" hidden></div><div class="agent-body stream" id="stream">${esc(job.partial)}</div>${questionsView(job)}`:''}
 ${t.pending?queueCard(t):''}
 ${t.error?`<div class="run-error">${esc(t.error)}<button class="plain" data-do="${t.team?'team-resume':t.needsReview?'retryReview':'retry'}">${icon('rotate-ccw',14)}${t.team?'Продолжить с паузы':t.needsReview?'Повторить только ревью':'Вернуть запрос в поле ввода'}</button></div>`:''}`
}
// Only the current chat owns a history DOM. Its messages are appended by
// execute(), but a stale marker or recovered image can also change an old row.
let mountedChat
function paintHistory(t){
 const root=$('#thread-history')
 const rows=mountedChat.rows
 const galleryKey=m=>m.generated?.length?JSON.stringify(m.generated):null
 const stale=(m,i)=>!!t.outdated?.[(m.review?'review':m.role)+':'+i]
 if(rows.some(({message,text,old,images,warning},i)=>{
  const m=t.messages[i]
  return message!==m||text!==m.text||old!==stale(m,i)||images!==galleryKey(m)||warning!==m.imageWarning
 })){
  rows.length=0
  root.replaceChildren()
 }
 let added='',images=false
 for(let i=rows.length;i<t.messages.length;i++){
  const m=t.messages[i],old=stale(m,i)
  const label=old?'<span class="mem-badge caution">Устарело</span>':''
  added+=m.role==='user'?`<div class="user-msg">${esc(m.text)}${fileReceipt(m.files)}${label}</div>`:
   teamHistory(m,`<div class="agent-name">${mark(sym(m.model),24)}${m.final?'Итог команды':m.step?esc(m.step):m.review?'Ревью':m.direct?'Codex':m.model?'Оркестратор':t.importId?'История Codex':'Перенос'} <small>${esc(m.model?modelTitle(m.model):'')}</small>${label}<time>${esc(m.time)}</time>${m.runId?ib('agents-message:'+i,'history','Действия и файлы этого агента','agents-jump'):''}${ib('note:'+i,'bookmark','Сохранить в памяти')}</div><div class="agent-body prose">${m.checkWarning?`<p class="ctx-warning check-warning">${checkWarningText} Подробности в истории агента.</p>`:''}${formatReply(generatedText(m))}${generatedGallery(m)}</div>`)
  rows.push({message:m,text:m.text,old,images:galleryKey(m),warning:m.imageWarning})
  if(m.generated?.length||m.role==='assistant'&&m.text?.includes('generated_images'))images=true
 }
 if(added)root.insertAdjacentHTML('beforeend',added)
 const gallery=generatedGallery(t)
 if(mountedChat.gallery!==gallery){
  $('#thread-gallery').innerHTML=gallery
  mountedChat.gallery=gallery
  images=true
 }
 return images
}
function composer(p,t){
 const mode=effective(), busy=t&&live.has(t.id)
 const entries=queued(p)
 const stopOnly=busy&&(mode==='full'||computerRun()||t.remote&&!t.remote.closed)
 const delayed=!stopOnly&&!t?.pending&&(projectBusy(p)||entries.length)
 const label=stopOnly?'Остановить':delayed?'Поставить в очередь':'Отправить'
 if(t?.state==='waiting'&&busy)return `<div class="write">${followupList(t,entries)}<div class="queue-foot"><button class="plain" data-do="stop">${icon('square',14)}Остановить</button><button class="plain" data-do="new">${icon('plus',15)}Новая задача</button></div></div>`
 if(t?.pending)return '<div class="write queue-foot"><button class="plain" data-do="new">'+icon('plus',15)+'Новая задача</button></div>'
 return `<div class="write">${mode==='full'?`<button class="warning-bar" data-do="permit:project">${icon('shield-alert',15)}Полный доступ · ${platform}<b>${busy?'До конца запуска':'Ограничить'}</b></button>`:''}
 ${followupList(t,entries)}
 ${delayed?`<div class="queue-notice">${icon('clock-3',14)}${busy?'Отправить в очередь этого чата':'Запрос встанет в очередь проекта'} · № ${entries.length+1}</div>`:''}
 ${!busy&&db.mode!=='direct'?`<div id="skill-suggestion">${suggestion(p,drafts.get(activeId())||'')}</div>`:''}
 ${busy?'':computerNote()}
 <div class="compose">
 <div id="attachments">${renderAttachments()}</div>
 <textarea rows="1" id="input" placeholder="${stopOnly?'Можно подготовить следующий запрос…':busy?'Добавь сообщение в очередь…':db.mode==='direct'?'Напиши Codex…':'Напиши оркестратору…'}" aria-label="Сообщение оркестратору" maxlength="24000">${esc(drafts.get(activeId())||'')}</textarea>
 <div class="row">${ib('attach-pick','paperclip','Прикрепить файлы','attach-pick')}${busy?'':computerToggle()}<button class="target" data-do="target">${icon('corner-down-right',15)}${t?.id||'Новая задача'}${icon('chevron-down',13)}</button>
 <button data-do="mode" class="mode">${icon('sliders-horizontal',15)}${modeLabels[db.mode]}${icon('chevron-down',13)}</button>
 <button data-do="access" class="mode access ${mode}">${icon(mode==='full'?'shield-alert':'shield-check',15)}<span>${accessLabels[mode]}</span>${icon('chevron-down',13)}</button>
 ${!stopOnly?`<button data-do="context" class="mode context-open" aria-label="Контекст" title="Посмотреть контекст перед отправкой" aria-pressed="${!!p.previewContext}">${icon('layers-3',16)}<span>Контекст</span></button>`:''}
 ${busy&&!stopOnly?ib('stop','square','Остановить текущий запуск','queue-stop'):''}
 <button data-do="${stopOnly?'stop':'send'}" class="send" title="${label}" aria-label="${label}">${icon(stopOnly?'square':delayed?'clock-3':'arrow-up',18)}</button></div>
 </div><button id="auto-route" data-do="mode" hidden></button><div class="hint cut" title="${esc(p.cwd)}">${esc(uiError||p.cwd)}</div></div>`
}
function board(p){
 const attention=['waiting','error','paused']
 const waiting=queued(p).map(({t,q})=>q===t.pending?t:{id:t.id,title:q.text.slice(0,100),log:t.log,state:'queued',followup:true})
 const paused=p.tasks.flatMap(t=>(t.followups||[]).filter(q=>q.paused).map(q=>({id:t.id,title:q.text.slice(0,100),log:t.log,state:'paused',followup:true})))
 const lanes=[['queued','Очередь',waiting],['active','В работе',p.tasks.filter(t=>t.state==='active')],['waiting','Внимание',[...attention.flatMap(s=>p.tasks.filter(t=>displayState(t)===s)),...paused]],['done','Готово',p.tasks.filter(t=>displayState(t)==='done'&&!t.followups?.length)]]
 return `<section class="board"><div class="row"><h1>Задачи проекта</h1>${action('new','Новая задача')}</div><div class="columns">${lanes.map(([state,title,cards])=>{
 return `<section class="column"><h2>${cardState(state)}${title}<span class="count">${cards.length}</span></h2>
 ${cards.map(t=>`<button class="ticket" data-do="task:${t.id}"><span class="row small">${t.id}${t.followup?' · сообщение':''}${icon('arrow-up-right',16)}</span><strong>${esc(t.title)}</strong><span class="small">${esc(t.log.at(-1)?.time||'')}</span><span class="row team">${cardState(displayState(t))}<small>${displayLabel(t)}${t.last&&!t.pending?' · '+esc(modelTitle(t.last.id)):''}</small></span></button>`).join('')||'<div class="empty-board">Нет задач</div>'}</section>`}).join('')}</div></section>`
}
function resize(){
 const el=$('#input')
 if(el){el.style.height='auto';el.style.height=Math.min(146,el.scrollHeight)+'px'}
}
function render(scroll=false){
 const t=task(),p=project(),ws=$('#workspace'),prev=$('.conversation')?.scrollTop||0
 const input=document.activeElement
 const writing=input?.id==='input',sel=input?.selectionStart,end=input?.selectionEnd
 const field=input?.closest('.question-card')?input.dataset.field:null
 computerChosen()
 ws.className=(folded?'folded ':'')+(hideRight?'hideRight ':'')+(panel?'overlay ':'')
 const chat=t&&view==='chat'
 const left=sidebar(p),top=desktopHeader(p,t)
 const veil=panel?'<button class="veil" aria-label="Закрыть" data-do="dismiss"></button>':''
 const reuse=chat&&mountedChat?.task===t
 if(reuse){
  if(left!==mountedChat.left){
   mountedChat.tasks=null
   ws.querySelector('.left').outerHTML=left
   mountedChat.left=left
  }
  ws.querySelector('.top').outerHTML=top
  ws.querySelector('.write').outerHTML=composer(p,t)
  ws.querySelector('.right').outerHTML=inspector(p,t)
  ws.querySelector('.veil')?.remove()
  if(veil)ws.insertAdjacentHTML('beforeend',veil)
 }else{
  const thread='<div class="inner"><div id="thread-heading"></div><div id="thread-history"></div><div id="thread-gallery"></div><div id="thread-tail"></div></div>'
  ws.innerHTML=left+`<main>${top}${!p?welcome():view==='board'?board(p):`<div class="work"><section class="chat"><div class="conversation">${t?thread:blank(p)}</div>${composer(p,t)}</section>${inspector(p,t)}</div>`}</main>`+veil
  mountedChat=chat?{task:t,left,rows:[],gallery:''}:null
 }
 if(p){paintTasks(p);activateGraph(p)}
 if(chat){
  $('#thread-heading').innerHTML=threadHeading(t)
  $('#thread-tail').innerHTML=threadTail(t)
  if(paintHistory(t)||!reuse)hydrateGenerated()
 }
 if(t)updateFeed(t,live.get(t.id))
 refreshBadges();refreshAuto();if(db.network?.enabled)linkBadge();resize()
 const box=$('.conversation')
 if(box){
  if(!live.has(t?.id))box.onscroll=null
  box.scrollTop=scroll?box.scrollHeight:prev
  const card=$('.question-card')
  if(scroll&&card&&card.offsetHeight>box.clientHeight-20)card.scrollIntoView({block:'start'})
  if(writing&&!modal.open&&$('#input')){$('#input').focus();$('#input').setSelectionRange(sel,end)}
  if(field!=null&&!modal.open){
   const f=$('.question-card '+input.tagName+'[data-field="'+field+'"]'+(input.type==='radio'?'[value="'+input.value+'"]':''))
   f?.focus({preventScroll:true});if(input.tagName==='TEXTAREA')f?.setSelectionRange(sel,end)
  }}
}
function updateLive(t){
 if(t!==task())return
 const stream=$('#stream'),job=live.get(t.id)
 if(!stream||!job)return
 const feed=liveFeeds.get(t),label=$('#job-label')
 if(label.textContent!==job.status)label.textContent=job.status
 // Show the first token immediately. Coalesce later deltas and scroll only
 // once per frame. A different chat, question or turn replaces this node.
 if(job.partial&&!stream.firstChild)stream.textContent=job.partial
 if(!stream.frame)stream.frame=requestAnimationFrame(()=>{
  stream.frame=null
  if(!stream.isConnected||live.get(t.id)!==job)return
  if(stream.textContent!==job.partial)stream.textContent=job.partial
  if(!feed.reading&&!job.questions.size){
   const box=stream.closest('.conversation')
   box.scrollTop=box.scrollHeight
  }
 })
 // The host can deliver a burst of tool updates in a single callback.
 if(!stream.feedPending){
  stream.feedPending=true
  queueMicrotask(()=>{
   stream.feedPending=false
   if(stream.isConnected)updateFeed(t,job)
  })
 }
}
