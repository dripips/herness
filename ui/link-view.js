let linkView={},linkActing=false,linkDraftTimer
const fingerprint=id=>id.slice(0,8)+' · '+id.slice(-8)
const linkDate=at=>at?new Date(at).toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'}):'Нет связи'
const remoteLabel=r=>({sent:'Жду подтверждения',unknown:'Проверяю доставку',active:'Принято · в работе',revoked:'Связь отозвана',rejected:'Отклонено'})[r.state]||statuses[r.state]
const linkSelect=(id,options,value)=>`<select id="${id}">${options.map(([k,label])=>`<option value="${esc(k)}" ${value===k?'selected':''}>${esc(label)}</option>`).join('')}</select>`
const linkNav=(cmd,title,ico='chevron-left')=>`<button class="link-nav" data-do="link-${cmd}">${icon(ico,15)}${title}</button>`
const linkDesc=(title,desc,ico='monitor')=>`<div class="link-desc"><i>${icon(ico,21)}</i><div><b>${esc(title)}</b><small>${esc(desc)}</small></div></div>`
const linkScreen=()=>modal.open?$('#link-panel'):null
const currentPeer=()=>findPeer(linkView.peer)
const linkProject=()=>currentPeer()?.projects.find(x=>x.key===linkView.key)
const linkReceipt=()=>network()?.outgoing.find(r=>r.request===linkView.request)
const linkGitLabel=git=>git===undefined?'Папка недоступна':git===null?'Версия Git неизвестна':git.branch+' · '+git.commit.slice(0,8)+(git.dirty?' · есть изменения':' · чистая копия')
function linkBadge(){
 const b=$('#link-badge')
 if(b){
  const count=network()?.outgoing.filter(x=>x.unread).length||0
  b.hidden=!count&&!linkCandidate
  b.textContent=count+(linkCandidate?1:0)
 }
}
function updateReceipt(){
 const r=linkReceipt()
 if(!r||linkView.state!==r.state||linkView.rev!==r.rev||linkView.canReply!==canContinue(currentPeer(),linkProject(),r))return false
 if($('#link-error')){$('#link-error').textContent=linkFault;$('#link-error').hidden=!linkFault}
 const snapshot=linkSnapshots.get(r),box=$('#link-live')
 if(box&&snapshot&&linkView.lastSnapshot!==snapshot.at){
  linkView.lastSnapshot=snapshot.at
  const open=box.querySelector('details')?.open??!r.question
  box.innerHTML=progressPanel(snapshot,open)
 }
 const controls=$('#link-stop')
 if(controls&&linkView.stopping!==stopPending(r)){
  controls.innerHTML=linkStopButton(r)
  if($('.link-question'))$('.link-question').inert=linkView.stopping
 }
 return true
}
function linkRefresh(){
 linkBadge()
 if(!linkScreen()||linkActing||linkView.screen==='relay-setup')return
 const v=linkView,focus=document.activeElement
 const locked=focus?.matches('#link-panel input,#link-panel textarea,#link-panel select')||$('#link-note-offer[open]')
 if(v.screen==='compose'&&linkProject()){
  if($('#link-error')){$('#link-error').textContent=linkFault;$('#link-error').hidden=!linkFault}
  updateLinkSend()
  return
 }
 if(v.screen==='result'&&updateReceipt())return
 if(v.screen==='setup'||v.screen==='forget'||v.screen==='unpair'||['grant','scope'].includes(v.screen)&&currentPeer()||locked&&v.screen!=='result'&&!linkCandidate)return
 linkDraw()
}
function linkSetup(){
 const again=network()?.enabled
 return `${again?'':relaySetup.entry()}
 <label class="portable-field">${again?'Адрес Relay':'Адрес готового Relay'}<input id="link-url" type="url" autocomplete="off" placeholder="https://relay.example.com" value="${esc(again?network().url:linkConfig?.url||'')}" ${again?'readonly':''}></label>
 ${again?'<small>Повторный вход сохранит чаты и разрешения устройств.</small>':''}
 ${again?'':`<div class="auth-type" aria-label="Способ подключения"><button data-do="link-method:password" aria-pressed="true">Логин и пароль</button><button data-do="link-method:key" aria-pressed="false">Ключ сервера</button></div>`}
 <div id="password-login">
 <label class="portable-field">Логин<input id="link-login" type="text" maxlength="64" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="Имя пользователя"></label>
 <label class="portable-field">Пароль<input id="link-password" type="password" maxlength="1024" autocomplete="current-password" placeholder="Пароль Relay"></label>
 <small>Herness сохранит сессию на 30 дней. Пароль на компьютере не сохраняется.</small>
 </div>
 <div id="key-login" hidden><label class="portable-field">Ключ сервера<input id="link-token" type="password" maxlength="128" autocomplete="off" placeholder="От 32 символов"></label><small>Для Relay с общим ключом. Устройства подтверждаются отдельно.</small></div>`+
 actions('link-configure',again?'Войти снова':'Подключиться',again?'link-home':'close','Отмена')
}
const phonePeer=peer=>peer.platform==='iOS'||peer.platform==='Android'
const peerIcon=peer=>phonePeer(peer)?'smartphone':peer.platform==='Windows'?'monitor':'laptop'
function peerAccessSummary(peer){
 if(!phonePeer(peer))return 'Проектов на устройстве · '+peer.projects.length
 const count=peer.grants.filter(g=>g.companion&&folderFor(g.pid)).length
 if(!count)return 'Нет проектов на телефоне'
 const word={one:'проект',few:'проекта',many:'проектов'}[new Intl.PluralRules('ru').select(count)]
 return 'На телефоне · '+count+' '+word
}
function peerChannel(peer,detail=false){
 if(peer.pairing)return 'Подключение'
 if(lanHere(peer))return detail?'Локальная сеть · напрямую':'Локальная сеть'
 if(!peerHere(peer))return detail?'Последняя связь '+linkDate(peer.last):'Нет связи'
 return linkPresence.get(peer.id)?.local?'Жду Relay':'Через Relay'
}
function linkHome(){
 const n=network()
 if(linkCandidate&&linkInvitation&&linkFresh(linkInvitation.at,600000)){
  return linkDesc(linkCandidate.name,'Код устройства · '+fingerprint(linkCandidate.id),'key-round')+
   paragraph('Сверь этот код на втором компьютере. Подтверди только своё устройство. Доступ к проектам настраивается отдельно.')+
   actions('link-accept','Подтвердить устройство','link-cancel','Отклонить')
 }
 if(linkInvitation&&!linkFresh(linkInvitation.at,600000))linkInvitation=linkCandidate=null
 if(linkJoining&&!linkFresh(linkJoining.at,600000))linkJoining=null
 const protocol=n.url.startsWith('https://')?(linkStreaming?'HTTPS + WSS':'HTTPS'):(linkStreaming?'HTTP + WS':'HTTP')
 const transport=linkFault?'Relay недоступен':(linkStreaming?'В реальном времени · ':'')+'Relay · '+protocol
 const device=linkDesc(deviceName(),transport+' · '+n.url,platform==='macOS'?'laptop':'monitor')
 const peers=n.peers.map(peer=>{
  const here=lanHere(peer)||peerHere(peer)&&!linkPresence.get(peer.id)?.local
  return `<button class="link-peer" data-do="link-peer:${peer.id}">
   ${icon(peerIcon(peer),22)}
   <span><strong>${esc(peer.name)}</strong><small>${esc([peer.platform,peer.version&&'Herness '+peer.version,peerAccessSummary(peer)].filter(Boolean).join(' · '))}</small></span>
   <span class="link-state ${here?'online':''}">${peerChannel(peer)}</span>${icon('chevron-right',16)}</button>`
 }).join('')
 const invite=linkInvitation?`<section class="link-invite"><strong>Одноразовое приглашение</strong><small>Введи его на другом устройстве до ${esc(new Date(linkInvitation.at+600000).toLocaleTimeString('ru-RU'))}. Отправляй только себе.</small>
 <textarea readonly rows="3" id="link-code">HN1.${n.id}.${linkInvitation.nonce}.${linkInvitation.at}</textarea>
 <div class="end">${linkNav('cancel','Отменить','x')}${action('link-copy','Скопировать')}</div></section>`:
 linkJoining?paragraph('Ожидаю подтверждения на другом устройстве. Твой код · '+fingerprint(n.id))+linkNav('cancel','Отменить запрос','x'):
 `<div class="link-pair">${linkNav('invite','Создать приглашение','plus')}${linkNav('join','Ввести приглашение','key-round')}</div>`
 return device+`<div class="link-label">Доверенные устройства</div>`+(peers||paragraph('Подключи телефон или другой компьютер и выбери, какие проекты ему доступны.'))+invite+
 linkNoteInbox()+linkResults()+relaySetup.entry()+`<div class="link-foot"><small>Код устройства · ${fingerprint(n.id)}</small>${linkNav('reauth','Войти снова','key-round')}${linkNav('forget','Отключиться','wifi-off')}</div>`
}
function linkResults(peer){
 const list=network().outgoing.filter(r=>!peer||r.peer===peer.id&&r.session===peer.session)
 if(!list.length)return ''
 return '<div class="link-label">Отправленные задачи</div><div class="link-out">'+list.map(r=>option('link-result:'+r.request,esc(r.text.slice(0,85)),
  esc([r.name,r.title,remoteLabel(r)].join(' · ')),r.unread?'circle-dot':r.state==='done'?'circle-check':r.question?'message-circle':'send-horizontal')).join('')+'</div>'
}
function linkPeerPage(peer){
 if(peer.pairing)return paragraph('Ожидаю подтверждения со второго устройства. Повторная доставка выполняется автоматически до истечения приглашения.')+linkNav('unpair','Отменить подключение','x')
 const projects=peer.projects.map(g=>option('link-project:'+g.key,esc(g.name)+' · '+accessLabels[g.access],
   esc((g.unavailable?'Недоступен':g.busy?'Занят':peerHere(peer)?'Свободен':'Нет связи')+' · '+linkGitLabel(g.git)),'folder-git-2')).join('')
 const grants=peer.grants.map(g=>option('link-remove:'+g.key,esc(folderFor(g.pid)?.name||'Недоступно')+' · '+accessLabels[g.access],
  'Отозвать доступ и остановить связанные запуски','shield-check',icon('x',15))+
  linkProgressConsent('link-progress:'+g.key,g.progress)+
  (g.companion?'<p class="link-scope">Управление с телефона · чаты и действия'+(phoneScope(g,'full')?' · Полный доступ Codex':'')+(g.forge?' · Git'+(g.access==='project'?' и слияние':''):'')+(g.workspace?' · Файлы':'')+(g.servers?' · Серверы':'')+(linkFullFiles(g)?' · Скрытые файлы и .env':'')+(linkConsoleGranted(g)?' · Терминал ПК':'')+(linkConsoleGranted(g,true)?' · Консоль SSH':'')+'</p>':'')).join('')
 return linkDesc(peer.name,[peer.platform,peer.version&&'Herness '+peer.version,peerChannel(peer,true),'Сквозное шифрование',fingerprint(peer.id)].filter(Boolean).join(' · '),peerIcon(peer))+
 (phonePeer(peer)?option('link-scope','Проекты и права','Доступно '+peer.grants.filter(g=>g.companion&&folderFor(g.pid)).length+' из '+db.projects.length+' · Файлы, серверы и локальная сеть','folder-tree'):
  `<div class="link-label">На другом компьютере</div>`+(projects||paragraph('На втором компьютере выбери этот компьютер и нажми «Разрешить проект».')))+
 `<div class="link-label">Доступ для «${esc(peer.name)}» на этом компьютере</div>${grants}`+
 (peer.grants.length<32?option('link-grant','Разрешить проект','Выбрать локальную папку и права','folder-plus'):'')+
 linkResults(peer)+`<div class="link-foot"><small>Код и сессии Codex хранятся на исполнителе.</small>${linkNav('unpair','Забыть устройство','shield-off')}</div>`
}
function linkProgressConsent(id,checked){
 return `<label class="check link-consent"><input type="checkbox" id="${id}" ${checked?'checked':''}>
 <span>Передавать ход работы для новых запросов этого устройства
 <small>Модель, план, комментарии, черновик ответа, действия и имена файлов могут содержать данные проекта. Локальные задачи и экран остаются здесь.</small></span></label>`
}
function linkScopePage(peer){
 const rows=db.projects.map((p,i)=>{
  const g=peer.grants.find(x=>x.pid===p.id&&x.companion)
  return `<div class="scope-row" data-folder="${esc(p.id)}">
   <div class="scope-folder"><strong>${esc(p.name)}</strong><small title="${esc(p.cwd)}">${esc(p.cwd)}</small></div>
   ${linkSelect('scope-access-'+i,[['','Нет доступа'],['read','Чтение'],['project','Запись']],g?.access||'')}
   <button type="button" class="scope-full" data-scope="full" aria-label="Полный доступ · ${esc(p.name)}">${icon('shield-check',15)}Полный доступ</button>
   <div class="scope-perms">${[
    ['workspace','Файлы'],['servers','Серверы'],['forge','Git'],
    ['fullFiles','Скрытые файлы и .env',linkFullFiles(g)],
    ['terminal','Терминал ПК',linkConsoleGranted(g)],['sshTerminal','Консоль SSH',linkConsoleGranted(g,true)],
    ['fullAccess','Полный доступ Codex',phoneScope(g,'full')]
   ].map(([key,title,checked=g?.[key]===true])=>
    `<label><input type="checkbox" name="${key}" ${checked?'checked':''} ${g?'':'disabled'}>${title}</label>`).join('')}</div>
  </div>`
 }).join('')
 return '<section id="scope-settings">'+linkDesc('Проекты и права',peer.name+' · '+deviceName(),'smartphone')+
 `<label class="check link-consent"><input type="checkbox" id="link-lan" ${peer.lan?'checked':''}><span>Локальная сеть
 <small>Подключаться напрямую в одной сети. При потере связи телефон вернётся к Relay.</small></span></label>
 <div class="scope-toolbar"><strong id="scope-count"></strong>${linkNav('all','Все проекты','check-check')}</div>
 <div class="scope-list">${rows||paragraph('Сначала открой проект на компьютере.')}</div>`+
 '<small class="scope-warning">Терминал и полный доступ позволяют менять файлы вне проекта. Включай их только для доверенного телефона.</small>'+
 '<details class="scope-help"><summary>Как работают разрешения</summary>'+
 paragraph('«Все проекты» добавляет текущие папки для чтения. Новые папки подключаются отдельно.')+
 paragraph('Чтобы открыть скрытые файлы и .env в проекте или на серверах SSH и SFTP, выбери «Запись» и отметь «Файлы» или «Серверы». Закрытые ключи, хранилища паролей и служебные папки остаются недоступны в редакторе.')+
 paragraph('«Терминал ПК» разрешает команды от твоего имени на компьютере. «Консоль SSH» доступна при выборе «Серверы» и запускает команды на разрешённых SSH-профилях с правами их пользователей. Обе консоли требуют «Запись».')+
 paragraph('«Полный доступ Codex» разрешает запускать команды вне папки проекта с правами твоего пользователя и доступом к сети. Выбери «Запись» и включи его только для доверенного телефона. Каждый такой запуск подтверждается на телефоне.')+
 paragraph('«Файлы» открывает папку проекта, «Серверы» — профили, видимые на телефоне, включая явно разрешённые подключения root, «Git» — изменения и запросы на слияние. При выборе «Запись» можно менять файлы и подтверждать слияние в отмеченных разделах. Смена уровня доступа остановит связанные запуски.')+
 '</details>'+actions('link-save-scope','Сохранить','link-back','Отмена')+'</section>'+
 `<section id="scope-confirm" role="group" aria-labelledby="scope-confirm-title" hidden>
  <h3 id="scope-confirm-title">Включить полный доступ?</h3>
  ${linkDesc(peer.name,'Телефон · '+fingerprint(peer.id),'smartphone')}
  <div class="scope-target"><strong></strong><small></small></div>
  <strong>Возможности телефона</strong>
  <ul>
   <li>Читать и менять файлы проекта и разрешённых серверов, включая скрытые файлы и значения в .env.</li>
   <li>Открывать терминал компьютера и консоль SSH, запускать Codex с полным доступом.</li>
   <li>Управлять задачами, просматривать изменения и принимать запросы на слияние.</li>
  </ul>
  <div class="link-caution">${icon('shield-alert',19)}<span>Команды могут менять и удалять файлы за пределами проекта. Доверяй этот доступ только своему телефону.</span></div>
  <small>Права вступят в силу после сохранения настроек.</small>
  <div class="end"><button type="button" class="plain" data-scope="cancel">Отмена</button>
   <button type="button" class="primary" data-scope="confirm">Выбрать все права</button></div>
 </section>`
}
function scopeConfirmation(button){
 const settings=$('#scope-settings'),prompt=$('#scope-confirm')
 if(!settings||!prompt||linkView.screen!=='scope'||linkActing)return
 if(button.dataset.scope==='full'){
  const row=button.closest('.scope-row')
  if(!row||!prompt.hidden)return
  row.dataset.pending='true'
  prompt.querySelector('.scope-target strong').textContent=row.querySelector('strong').textContent
  prompt.querySelector('.scope-target small').textContent=row.querySelector('small').textContent
  settings.hidden=true;prompt.hidden=false;modal.scrollTop=0
  prompt.querySelector('[data-scope=cancel]').focus()
  return
 }
 const row=settings.querySelector('.scope-row[data-pending]')
 if(!row||prompt.hidden)return
 delete row.dataset.pending
 const apply=button.dataset.scope==='confirm'
 if(apply){
  row.querySelector('select').value='project'
  for(const field of row.querySelectorAll('input'))field.checked=true
 }
 prompt.hidden=true;settings.hidden=false
 updateScope()
 const next=row.querySelector(apply?'select':'.scope-full')
 next.focus({preventScroll:true})
 row.scrollIntoView({block:'nearest'})
}
document.addEventListener('click',e=>{
 const button=e.target.closest('#link-panel button[data-scope]')
 if(button&&e.isTrusted)scopeConfirmation(button)
})
modal.addEventListener('cancel',e=>{
 const cancel=$('#scope-confirm:not([hidden]) [data-scope=cancel]')
 if(cancel){e.preventDefault();scopeConfirmation(cancel)}
})
function updateScope(){
 const rows=document.querySelectorAll('#link-panel .scope-row')
 let count=0
 for(const row of rows){
  const select=row.querySelector('select')
  select.setAttribute('aria-label','Права · '+row.querySelector('strong').textContent)
  if(select.value)count++
  const servers=row.querySelector('[name=servers]').checked,workspace=row.querySelector('[name=workspace]').checked
  for(const field of row.querySelectorAll('input')){
   const write=['terminal','sshTerminal','fullAccess','fullFiles'].includes(field.name)
   field.disabled=!select.value||write&&select.value!=='project'||field.name==='sshTerminal'&&!servers||
    field.name==='fullFiles'&&!servers&&!workspace
   if(field.disabled&&write)field.checked=false
  }
  row.querySelector('.scope-full').disabled=select.value==='project'&&!row.querySelector('input:not(:checked)')
 }
 $('#scope-count').textContent='Выбрано '+count+' из '+rows.length
}
document.addEventListener('change',e=>{if(e.target.matches('#link-panel .scope-row :is(select,input)'))updateScope()})
async function saveScope(peer){
 if(!trusted(peer)||peer.pairing||!phonePeer(peer))throw Error('Проверь подключение телефона.')
 const previous=peer.grants,lan=peer.lan,next=[...previous]
 for(const row of document.querySelectorAll('#link-panel .scope-row')){
  const pid=row.dataset.folder,access=row.querySelector('select').value
  if(!folderFor(pid))throw Error('Список проектов изменился. Открой настройки ещё раз.')
  const old=previous.find(g=>g.pid===pid)
  if(!access){
   if(old?.companion)next.splice(next.indexOf(old),1)
   continue
  }
  if(!linkAccess(access))throw Error('Проверь уровень доступа.')
  const opts=Object.fromEntries(Array.from(row.querySelectorAll('input'),field=>[field.name,!field.disabled&&field.checked]))
  if((opts.fullAccess||opts.terminal||opts.sshTerminal||opts.fullFiles)&&access!=='project')throw Error('Для дополнительных прав выбери «Запись».')
  if(opts.sshTerminal&&!opts.servers)throw Error('Для консоли SSH выбери «Серверы».')
  if(opts.fullFiles&&!opts.workspace&&!opts.servers)throw Error('Для скрытых файлов выбери «Файлы» или «Серверы».')
  if(old?.companion&&old.access===access&&Object.entries(opts).every(([k,v])=>!!old[k]===v))continue
  const key=old?.companion&&old.access===access?old.key:linkNonce()
  const grant={pid,key,access,progress:!!old?.progress,companion:true,...opts}
  if(old)next[next.indexOf(old)]=grant
  else next.push(grant)
 }
 if(next.length>32)throw Error('Одному устройству можно открыть до 32 проектов. Уменьши выбор.')
 peer.grants=next;peer.lan=$('#link-lan').checked
 try{await persist()}catch(e){peer.grants=previous;peer.lan=lan;throw e}
 let revoked=false
 for(const g of previous){
  const current=grantFor(peer,g.key)
  if(!current)stopLinkedJobs(peer,g.key)
  else if(phoneScope(g,'full')&&!phoneScope(current,'full'))revokePhone(peer,g.key,true)
  else continue
  revoked=true
 }
 if(revoked)await persist()
 refreshLan()
 linkGo('peer',{peer:peer.id})
 publishPresence(peer)
}
function linkGrantPage(peer){
 const folders=db.projects.filter(p=>!peer.grants.some(g=>g.pid===p.id))
 if(!folders.length)return paragraph('Нет доступных папок. Открой проект в Herness или отзови прежнее разрешение перед сменой прав.')
 return linkDesc(peer.name,'Сможет запускать Codex на '+deviceName(),'shield-check')+
 `<label class="portable-field">Папка на этом компьютере${linkSelect('link-folder',folders.map(p=>[p.id,p.name+' · '+p.cwd]),project()?.id)}</label>
 <label class="portable-field">Разрешить${linkSelect('link-access',[['read','Только чтение'],['project','Работа в папке проекта']],'read')}</label>`+
 paragraph('Запросы с этого устройства будут выполняться автоматически за счёт подписки на этом компьютере. В ответ передаются вопросы и итог, где могут быть фрагменты кода. Удалённый компьютер увидит название проекта и состояние Git.')+
 `<label class="check"><input type="checkbox" id="link-consent">Разрешаю удалённый запуск в этой папке</label>`+
 linkProgressConsent('link-progress',false)+
 `<label class="check link-consent"><input type="checkbox" id="link-companion"><span>Управление с телефона
 <small>Разрешить видеть локальные чаты и действия, в том числе команды и поисковые запросы. Можно продолжать задачи, отвечать агенту и останавливать запуски в рамках выбранного доступа. Тексты могут содержать конфиденциальные данные. Приватные диалоги скрыты.</small></span></label>
 <label class="check link-consent"><input type="checkbox" id="link-forge"><span>Git на телефоне
 <small>Разрешить просмотр изменений и запросов на слияние. При доступе на запись можно также сливать выбранную ревизию после подтверждения на телефоне.</small></span></label>`+
 actions('link-allow','Разрешить запуск','link-back','Отмена')
}
function linkCompose(peer,g){
 const reply=linkView.reply,local=folderFor(g.local)
 const mismatch=local&&(!g.git||!linkView.git||!sameGit(g.git,linkView.git)||g.git.dirty)
 linkView.confirmGit=g.git;linkView.compare=!!mismatch
 return linkDesc(g.name,peer.name+' · '+accessLabels[reply?.access||g.access]+(reply?' · продолжение диалога':' · один запуск Codex'),'folder-git-2')+
 `<div class="link-git">${icon('git-branch',15)}<span>${esc(peer.name)}<b>${esc(linkGitLabel(g.git))}</b></span></div>
 <label class="portable-field">Сравнить с папкой на ${esc(deviceName())}${linkSelect('link-match',[['','Без сопоставления'],...db.projects.map(p=>[p.id,p.name+' · '+p.cwd])],g.local||'')}</label>
 ${local?`<div class="link-git">${icon('git-compare-arrows',16)}<span>${esc(local.name)}<b>${esc(linkGitLabel(linkView.git))}</b></span></div>`:''}
 ${mismatch?'<label class="link-caution"><input type="checkbox" id="link-confirm">Версии различаются или не проверены. Выполнить на выбранной удалённой копии.</label>':''}
 ${reply?'<div class="link-answer">'+esc(reply.body)+'</div>':''}
 <label class="portable-field">${reply?'Ответ или уточнение':'Новая задача'}<textarea id="link-text" rows="4" maxlength="12000" placeholder="${reply?'Что уточнить агенту?':'Что сделать в проекте?'}">${esc(reply?reply.draft||'':g.draft)}</textarea></label>
 <div class="link-launch">${linkSelect('link-privilege',reply?[[reply.access,accessLabels[reply.access]]]:g.access==='project'?[['read','Только чтение'],['project','Рабочая папка']]:[['read','Только чтение']],linkView.access||'read')}
 ${action('link-send',icon('arrow-up',15)+'Отправить на '+esc(peer.name))}</div>
 <small id="link-readiness"></small>
 ${peer.control?'<small>'+(g.progress?'Исполнитель разрешил передавать ход работы.':'Исполнитель передаст только вопросы и итог.')+'</small>':''}`+(reply?'':linkNoteOffer(peer,g))
}
function updateLinkSend(){
 const btn=$('[data-do="link-send"]')
 if(!btn)return
 const g=linkProject(),peer=currentPeer()
 const why=!g?'Разрешение отозвано. Открой список проектов заново.':
  !peerHere(peer)?'Нет связи с устройством. Черновик останется здесь.':
  g.unavailable?'Папка недоступна.':g.busy?'Проект занят. Дождись завершения текущей задачи.':
  !peer.ready?'На выбранном компьютере нужен вход в Codex.':
  linkView.reply&&!canContinue(peer,g,linkView.reply)?'Продолжение больше недоступно. Проверь диалог на исполнителе.':
  !sameGit(g.git,linkView.confirmGit)?'Удалённая версия изменилась. Обнови данные и сверь Git.':
  linkView.compare&&!$('#link-confirm')?.checked?'Подтверди выбор удалённой копии.':''
 btn.disabled=!!why||!$('#link-text').value.trim()||linkActing
 $('#link-readiness').textContent=why||'Запуск только по кнопке. Код синхронизируй через Git.'
}
function canContinue(peer,g,r){
 return !!(peer?.control&&g&&r?.state==='done'&&r.canReply&&peer.id===r.peer&&peer.session===r.session&&g.key===r.key&&
  (g.access==='project'||r.access==='read')&&!network().outgoing.some(next=>next.parent===r.request&&next.state!=='rejected'))
}
function linkStopButton(r){
 linkView.stopping=stopPending(r)
 return linkView.stopping?'<small role="status">Запрошена остановка. Жду подтверждения исполнителя…</small>':
  (r.stopAt?'<small>Остановка не подтверждена. Проверь состояние и повтори запрос.</small>':'')+
  '<button class="live-stop" data-do="link-stop">'+icon('square',12)+'Остановить задачу</button>'
}
function progressPanel(s,open){
 if(!s)return '<small>Жду первые действия исполнителя…</small>'
 const role=Object.hasOwn(agentRoles,s.role)?agentRoles[s.role]:'Агент'
 const time=new Date(s.at).toLocaleTimeString('ru-RU')
 const steps=s.plan.map(i=>`<li>${icon(i.status==='completed'?'circle-check':i.status==='inProgress'?'loader-circle':'circle',14)}${esc(i.step)}</li>`).join('')
 const rows=s.rows.map(i=>{
  const label=Object.hasOwn(agentOps,i.operation)?agentOps[i.operation][1]:liveTypes[i.type][1]
  return `<li>${icon(liveTypes[i.type][0],15)}<span>${esc(i.text||label)}
    ${i.files.map(f=>'<code>'+esc(f)+'</code>').join('')}</span>
    <small class="${i.state}">${esc(liveStates[i.state][1])}</small></li>`
 }).join('')
 return `<details class="link-progress" ${open?'open':''}>
 <summary>${icon('activity',16)}Ход работы · ${esc(modelTitle(s.model))}${icon('chevron-down',14)}</summary>
 <small>${esc(role)} · ${esc(time)} · последние действия</small>
 ${steps?'<strong>План</strong><ul>'+steps+'</ul>':''}
 ${rows?'<ul>'+rows+'</ul>':''}
 ${s.partial?'<strong>Промежуточный ответ</strong><p>'+esc(s.partial)+'</p>':''}</details>`
}
// Preserve an unsent answer only for this exact question. Drafts never enter
// the database and cannot migrate to a later request that repeats the same ID.
const linkedDrafts=new WeakMap()
function readLinkedAnswers(q){
 return q.fields.map((_,i)=>{
  const checked=$('input[name="link-q-'+i+'"]:checked')
  return checked?Number(checked.value):$('#link-q-'+i)?.value||''
 })
}
function linkResultPage(r){
 linkView.rev=r.rev;linkView.state=r.state;linkView.canReply=canContinue(currentPeer(),linkProject(),r)
 const q=r.question,snapshot=linkSnapshots.get(r)
 linkView.lastSnapshot=snapshot?.at
 const draft=linkedDrafts.get(r)
 const values=q&&draft?.signature===JSON.stringify(q)?draft.values:[]
 const ask=q?`<section class="link-question" ${stopPending(r)?'inert':''}><strong>Вопрос агента</strong>
 ${q.fields.map((f,i)=>`<fieldset><legend>${esc(f.question)}</legend>
 ${f.choices.map((o,j)=>`<label class="q-choice"><input type="radio" name="link-q-${i}" value="${j}" ${values[i]===j?'checked':''}>${esc(o)}</label>`).join('')}
 ${f.other||!f.choices.length?`<textarea id="link-q-${i}" rows="2" placeholder="Свой ответ" maxlength="4000">${typeof values[i]==='string'?esc(values[i]):''}</textarea>`:''}</fieldset>`).join('')}
 <small>Ответ уйдёт агенту только в этой задаче. Не передавай секреты.</small>
 ${actions('link-answer','Ответить','link-skip','Пропустить')}</section>`:''
 return linkDesc(r.name+' · '+r.title,remoteLabel(r)+' · '+linkDate(r.updated||r.at),'send-horizontal')+
 `<p class="link-request">${esc(r.text)}</p>
 ${!remoteEnded(r)&&r.control?'<div id="link-stop">'+linkStopButton(r)+'</div>':''}
 ${!remoteEnded(r)&&r.progress?'<div id="link-live">'+progressPanel(snapshot,!q)+'</div>':''}
 ${ask}
 ${r.body?`<div class="link-answer">${esc(r.body)}</div>`:''}
 ${r.state==='waiting'&&!q?paragraph('Открой вопрос на компьютере исполнителя или обнови статус.'):''}
 ${!remoteEnded(r)&&!r.control?paragraph('Проверяю состояние уже отправленной задачи. Повторного запуска не будет.'):''}
 ${linkView.canReply?action('link-reply',icon('message-square',15)+'Ответить или продолжить'):''}
 ${r.parent?linkNav('result:'+r.parent,'Предыдущий ответ','history'):''}
 ${r.state==='rejected'&&r.parent&&linkProject()?linkNav('retry-reply','Вернуть уточнение','pencil'):''}
 ${['rejected','paused','error'].includes(r.state)&&!r.parent&&linkProject()?linkNav('draft','Вернуть в черновик','pencil'):''}
 <small class="link-number">Запрос · ${esc(r.request)}</small>`
}
function linkBody(){
 const v=linkView,peer=currentPeer(),n=network()
 if(!n?.enabled||v.screen==='setup')return linkSetup()
 if(v.screen==='compose'&&!linkProject())return paragraph('Папка отключена на исполнителе. Для запуска понадобится новое разрешение.')
 if(v.screen==='result'&&linkReceipt())return linkResultPage(linkReceipt())
 if(v.screen==='join')return paragraph('Вставь приглашение с другого устройства. Код одноразовый и действует 10 минут.')+`<label class="portable-field">Приглашение<textarea id="link-paste" rows="3" maxlength="160" placeholder="HN1.…"></textarea></label>`+actions('link-request','Запросить подключение','link-home','Отмена')
 if(v.screen==='forget')return paragraph('Подключение отключится, настройки сервера и выданные права будут удалены. Новая связь потребует подтверждения на обоих компьютерах. Отправленные задачи останутся на исполнителе.')+actions('link-clear','Отключить','link-home','Отмена')
 if(!peer)return linkHome()
 if(v.screen==='scope'&&phonePeer(peer))return linkScopePage(peer)
 if(v.screen==='grant')return linkGrantPage(peer)
 if(v.screen==='unpair')return paragraph('Устройство «'+esc(peer.name)+'» потеряет доступ ко всем локальным папкам. Уже внесённые изменения сохранятся.')+actions('link-revoke','Забыть','link-back','Отмена')
 if(v.screen==='compose'&&linkProject())return linkCompose(peer,linkProject())
 return linkPeerPage(peer)
}
function linkDraw(){
 if(!linkScreen())return
 if(linkView.screen==='relay-setup')return relaySetup.draw()
 const show=network()?.enabled
 const body=linkBody()
 $('#link-panel').innerHTML=`${show?`<div class="link-tools">${linkView.screen==='home'?'<span>'+icon('lock',14)+'Сквозное шифрование</span>':linkNav('back','Назад')}<button data-do="link-sync">${icon('refresh-cw',14)}Обновить</button></div>`:''}
 <div role="alert" id="link-error" ${!linkFault?'hidden':''}>${esc(lanSessions.size&&linkFault?'Relay недоступен. Локальное соединение работает.':linkFault)}</div>${lanFault?paragraph(esc(lanFault)):''}${body}`
 if($('#scope-count'))updateScope()
 updateLinkSend();linkBadge()
}
function linkGo(screen,values={}){
 linkView={screen,...values}
 linkDraw();modal.scrollTop=0
}
async function composeRemote(peer,g,reply){
 if(!g)throw Error('Разрешение больше не действует.')
 const local=folderFor(g.local)
 const git=local?await folderGit(local).catch(()=>undefined):undefined
 linkGo('compose',{peer:peer.id,key:g.key,git,reply})
}
function linkWarning(message){
 const box=$('#link-error')
 if(box){box.textContent=String(message);box.hidden=false;modal.scrollTop=0}
 else notice(String(message))
}
document.addEventListener('input',e=>{
 if(e.target.id==='link-text'){
  const g=linkProject()
  if(g){
   const target=linkView.reply||g
   target.draft=e.target.value
   clearTimeout(linkDraftTimer)
   linkDraftTimer=setTimeout(()=>persist().catch(()=>{}),300)
  }
  updateLinkSend()
 }
 if(e.target.id==='link-confirm')updateLinkSend()
 if(e.target.id==='link-consent'&&e.target.checked&&$('#link-error'))$('#link-error').hidden=true
 if(e.target.name?.startsWith('link-q-')){
  const text=$('#'+e.target.name)
  if(text)text.value=''
 }
 if(e.target.id.startsWith('link-q-')){
  const radio=$('input[name="'+e.target.id+'"]:checked')
  if(radio)radio.checked=false
 }
 if(e.target.closest('.link-question')){
  const r=linkReceipt()
  if(r?.question)linkedDrafts.set(r,{signature:JSON.stringify(r.question),values:readLinkedAnswers(r.question)})
 }
})
document.addEventListener('change',e=>{
 if(e.target.id.startsWith('link-progress:')){
  const peer=currentPeer(),key=e.target.id.slice('link-progress:'.length),grant=grantFor(peer,key)
  if(grant){
   grant.progress=e.target.checked
   if(!grant.progress){
    const p=folderFor(grant.pid)
    for(const t of p?.tasks||[])if(t.remote?.progress&&!t.remote.closed&&t.remote.key===key&&jobGrant(t,p)===peer){
     t.remote.progress=false
     notifyRemote(p,t)
    }
   }
   persist().then(()=>heartbeat(peer)).catch(linkWarning)
  }
 }
 if(e.target.id==='link-privilege')linkView.access=e.target.value
 if(e.target.id==='link-match'&&linkProject()){
  linkProject().local=e.target.value
  persist().catch(()=>{})
  composeRemote(currentPeer(),linkProject(),linkView.reply).catch(linkWarning)
 }
})
async function sendLinked(peer,g){
 const text=$('#link-text').value.trim(),access=$('#link-privilege').value
 const reply=linkView.reply,target=reply||g
 if(reply&&(!canContinue(peer,g,reply)||access!==reply.access))throw Error('Диалог изменился. Проверь предыдущий запрос.')
 if(!peerHere(peer)||!peer.ready||!g||g.busy||g.unavailable||!sameGit(g.git,linkView.confirmGit)||
    linkView.compare&&!$('#link-confirm')?.checked||!linkString(text,12000)||!linkAccess(access)||access==='project'&&g.access!=='project')
  throw Error('Условия отправки изменились. Обнови данные компьютера.')
 const lease=linkPresence.get(peer.id).lease
 const r={peer:peer.id,session:peer.session,key:g.key,title:g.name,name:peer.name,text,access,
  request:linkNonce(),state:'sent',at:linkNow(),queried:linkNow()}
 if(reply)r.parent=reply.request
 const payload={type:reply?'continue':'start',parent:r.parent,control:1,request:r.request,key:r.key,text,git:g.git,lease,access}
 const list=network().outgoing
 list.unshift(r);target.draft=''
 try{await persist()}catch(e){list.splice(list.indexOf(r),1);target.draft=text;throw e}
 linkGo('result',{request:r.request,peer:peer.id,key:r.key})
 try{
  if(!peerHere(peer)||!peer.projects.some(x=>x.key===r.key))throw Error('Проверь связь с исполнителем.')
  await peerSend(peer,payload)
 }catch(e){
  if(!r.rev&&r.state==='sent')r.state='unknown'
  await persist();linkFailure(e);linkDraw()
 }
}
async function sendLinkedAnswer(peer,r,decline){
 const q=r?.question
 if(!q||stopPending(r)||!trusted(peer)||peer.session!==r.session||r.rev!==linkView.rev)throw Error('Вопрос уже изменился. Обнови данные.')
 const answers=decline?[]:readLinkedAnswers(q).map(value=>typeof value==='string'?value.trim():value)
 if(answers.includes(''))throw Error('Ответь на каждый вопрос или пропусти запрос.')
 await peerSend(peer,{type:'answer',key:r.key,request:r.request,run:q.run,id:q.id,decline,answers})
 if(r.question===q&&$('.link-question')){
  $('.link-question').innerHTML=paragraph('Ответ отправлен. Жду подтверждения исполнителя.')+linkNav('retry-answer','Вернуться к вопросу','rotate-ccw')
 }
}
async function linkConnect(url,credentials){
 const n=network()
 const config=await linkIPC(n?.enabled?'reauth':credentials.token!==undefined?'configure':'login',{url,...credentials})
 if(n?.enabled){await linkInit();return linkGo('home')}
 clearLinkRuntime()
 db.network={id:config.id,url:config.url,enabled:true,cursor:0,peers:[],outgoing:n?.outgoing||[],declined:[]}
 await persist();await linkInit();return linkGo('home')
}
async function linkDispatch(cmd,arg){
 const n=network(),v=linkView,peer=currentPeer(),g=linkProject()
 if(cmd==='link-open'){
  popup('Компьютеры','<div id="link-panel" aria-busy="true">Проверяю подключение…</div>',true)
  modal.classList.add('link-modal')
  if(relaySetup.locked())return linkGo('relay-setup')
  if(!linkConfig)linkConfig=await linkIPC('info')
  if(n?.enabled&&!lanSessions.size&&!linkFault)await linkTick()
  return linkGo(n?.enabled?'home':'setup')
 }
 if(!linkScreen())return
 if(cmd==='link-relay-setup')return relaySetup.start()
 if($('#link-error'))$('#link-error').hidden=true
 if(cmd==='link-method'&&!n?.enabled){
  const key=arg==='key'
  $('#key-login').hidden=!key
  $('#password-login').hidden=key
  $('#link-password').value=$('#link-token').value=''
  for(const b of document.querySelectorAll('.auth-type button'))b.setAttribute('aria-pressed',String(b.dataset.do==='link-method:'+arg))
  return
 }
 if(cmd==='link-reauth'&&n?.enabled)return linkGo('setup')
 if(cmd==='link-configure'&&v.screen==='setup'){
  const url=$('#link-url').value.trim(),key=!$('#key-login').hidden
  const credentials=key?{token:$('#link-token').value.trim()}:{login:$('#link-login').value.trim(),password:$('#link-password').value}
  $('#link-token').value=$('#link-password').value=''
  return linkConnect(url,credentials)
 }
 if(!n?.enabled)return
 if(cmd.startsWith('link-note-'))return linkNoteAction(cmd,arg,peer,g)
 switch(cmd){
 case 'link-sync':
  refreshLan()
  if(lanSessions.size){for(const p of n.peers)if(lanHere(p))publishPresence(p);linkTick(true)}
  else await linkTick(true)
  if(v.screen==='scope')return
  if(v.screen==='compose'&&linkProject())return composeRemote(peer,linkProject(),v.reply)
  if(v.screen==='result'&&updateReceipt())return
  return linkDraw()
 case 'link-home':return linkGo('home')
 case 'link-back':
  if(['compose','grant','scope','unpair','result'].includes(v.screen)&&peer)return linkGo('peer',{peer:peer.id})
  return linkGo('home')
 case 'link-invite':
  linkInvitation={nonce:linkNonce(),at:linkNow()};linkJoining=linkCandidate=null
  return linkDraw()
 case 'link-copy':{
  const area=$('#link-code')
  area.focus();area.select()
  try{await navigator.clipboard.writeText(area.value)}
  catch{if(!document.execCommand('copy'))return linkWarning('Приглашение выделено. Скопируй его сочетанием клавиш.')}
  $('[data-do="link-copy"]').textContent='Скопировано'
  return
 }
 case 'link-cancel':linkInvitation=linkCandidate=linkJoining=null;return linkGo('home')
 case 'link-join':return linkGo('join')
 case 'link-request':{
  const [prefix,id,nonce,stamp,...extra]=$('#link-paste').value.trim().split('.')
  const at=Number(stamp)
  if(extra.length||prefix!=='HN1'||!linkId(id)||!linkKey(nonce)||!linkFresh(at,600000))throw Error('Приглашение недействительно или истекло.')
  if(n.id===id||findPeer(id))throw Error('Нужно приглашение с другого, ещё не подключённого устройства.')
  linkJoining={id,nonce,at}
  await linkSend(id,{type:'join',nonce,name:deviceName()})
  return linkGo('home')
 }
 case 'link-accept':{
  const candidate=linkCandidate
  if(!candidate||!linkInvitation||candidate.nonce!==linkInvitation.nonce||findPeer(candidate.id)||!linkFresh(linkInvitation.at,600000))throw Error('Создай новое приглашение.')
  const session=linkNonce()
  const paired=addPeer(candidate.id,session,candidate.name)
  paired.pairing={nonce:candidate.nonce,at:linkInvitation.at}
  linkInvitation=linkCandidate=null
  await persist()
  linkGo('home')
  return heartbeat(paired)
 }
 case 'link-forget':return linkGo('forget')
 case 'link-clear':{
  const pairs=[...n.peers]
  n.enabled=false
  for(const p of pairs)dropPeer(p)
  clearLinkRuntime()
  await persist()
  await Promise.allSettled(pairs.map(p=>linkSend(p.id,{type:'revoke',session:p.session})))
  linkConfig=await linkIPC('clear')
  return linkGo('setup')
 }
 case 'link-peer':if(findPeer(arg))return linkGo('peer',{peer:arg});return
 case 'link-scope':if(peer&&phonePeer(peer))linkGo('scope',{peer:peer.id});return
 case 'link-all':
  if(v.screen!=='scope')return
  for(const select of document.querySelectorAll('#link-panel .scope-row select'))if(!select.value)select.value='read'
  return updateScope()
 case 'link-save-scope':if(v.screen==='scope')return saveScope(peer);return
 case 'link-grant':return linkGo('grant',{peer:peer.id})
 case 'link-allow':{
  const pid=$('#link-folder').value,access=$('#link-access').value
  if(!trusted(peer)||peer.pairing||!folderFor(pid)||!linkAccess(access)||peer.grants.length>=32||peer.grants.some(g=>g.pid===pid))throw Error('Проверь папку и выданные права.')
  if(!$('#link-consent').checked)throw Error('Подтверди разрешение на выполнение задач.')
  const grant={pid,access,key:linkNonce(),progress:$('#link-progress').checked}
  if($('#link-companion').checked)grant.companion=true
  if($('#link-forge').checked){
   if(!grant.companion)throw Error('Сначала разреши управление с телефона.')
   grant.forge=true
  }
  peer.grants.push(grant)
  try{await persist()}catch(e){peer.grants=peer.grants.filter(g=>g!==grant);throw e}
  linkGo('peer',{peer:peer.id})
  return heartbeat(peer)
 }
 case 'link-remove':
  peer.grants=peer.grants.filter(x=>x.key!==arg)
  stopLinkedJobs(peer,arg)
  await persist();linkDraw()
  return heartbeat(peer)
 case 'link-unpair':return linkGo('unpair',{peer:peer.id})
 case 'link-revoke':
  dropPeer(peer);await persist();linkGo('home')
  await linkSend(peer.id,{type:'revoke',session:peer.session}).catch(()=>linkWarning('Доступ здесь закрыт. Вторая машина не подтвердила получение сообщения.'))
  return
 case 'link-project':return composeRemote(peer,peer.projects.find(x=>x.key===arg))
 case 'link-send':return sendLinked(peer,g)
 case 'link-result':{
  const r=n.outgoing.find(x=>x.request===arg)
  if(!r)return
  r.unread=false
  linkGo('result',{request:r.request,peer:r.peer,key:r.key})
  await persist();return
 }
 case 'link-stop':{
  const r=linkReceipt()
  if(!r?.control||remoteEnded(r)||stopPending(r)||!trusted(peer)||peer.session!==r.session||!g)return
  r.stopAt=linkNow()
  await requestStop(peer,r)
  await persist()
  if(!updateReceipt())linkDraw()
  return
 }
 case 'link-reply':case 'link-retry-reply':{
  const r=linkReceipt()
  const previous=cmd==='link-reply'?r:n.outgoing.find(x=>x.request===r?.parent)
  if(!canContinue(peer,g,previous))throw Error('Продолжение диалога недоступно.')
  if(previous!==r)previous.draft||=r.text
  return composeRemote(peer,g,previous)
 }
 case 'link-draft':
  if(!g||g.draft)throw Error('Для этой папки уже есть черновик или разрешение отозвано.')
  g.draft=linkReceipt().text;await persist();return composeRemote(peer,g)
 case 'link-retry-answer':return linkDraw()
 case 'link-answer':case 'link-skip':return sendLinkedAnswer(peer,linkReceipt(),cmd==='link-skip')
 }
}
async function linkAction(cmd,arg){
 if(linkActing)return
 linkActing=true;linkScreen()?.setAttribute('aria-busy','true')
 try{await linkDispatch(cmd,arg)}
 catch(e){linkWarning(e)}
 finally{linkActing=false;linkScreen()?.removeAttribute('aria-busy');updateLinkSend();linkBadge()}
}
