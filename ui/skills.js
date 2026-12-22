let skillView
const skillOpen=v=>v&&skillView===v&&v.p===project()&&modal.open&&v.panel.isConnected
const skillTitle=s=>s.body.match(/^description:\s*(.+)$/m)?.[1]||s.reason
function skillTabs(items,active){
 return `<div class="skill-tabs seg">
  <button data-do="skills" aria-pressed="${active==='local'}">Установленные <span>${catalog[project().id]?.length||0}</span></button>
  <button data-do="skill-catalog" aria-pressed="${active==='catalog'}">Каталог <span>${items.length}</span></button>
 </div>`
}
async function skillsDialog(tab='local'){
 const p=project()
 await getSkills(p)
 if(p!==project())return
 const pinned=p.pinned||[], all=catalog[p.id]||[], items=projectCatalog(p)
 const error=skillLibrary.get(p.id)?.error
 const query=drafts.get(activeId())||''
 const local=()=>{
  const names=[...new Set([...pinned,...all])]
  return `<p class="skill-intro">Закрепи до трёх навыков для всех задач проекта. Остальные Herness подберёт по запросу.</p>`+
   (names.map(name=>{
    const checked=pinned.includes(name)
    const item=items.find(s=>s.id===name)
    const label=!all.includes(name)?'Недоступен · снять закрепление':task()?.last?.skills?.includes(name)?'Выбран в последнем запросе':item?name:''
    return option('pinSkill:'+esc(name),esc(item?.title||name),esc(label),'blocks',icon(checked?'circle-check':'circle',16))
   }).join('')||paragraph('В стандартных папках ещё нет навыков. Выбери подходящий в каталоге.'))
 }
 const library=()=>{
  const recommended=new Set(suggestedSkills(p,query).map(i=>i.id))
  const entries=[...items].sort((a,b)=>Number(recommended.has(b.id))-Number(recommended.has(a.id)))
  return `<p class="skill-intro">Все инструкции входят в Herness. Установка в проект «${esc(p.name)}» требует твоего подтверждения.</p>
   <div id="skill-catalog">${entries.map(i=>{
    const label=i.status==='installed'?'Установлен':i.status==='conflict'?'Конфликт':p.hiddenSkills?.includes(i.id)?'Скрыт':recommended.has(i.id)?'К задаче':''
    return `<button data-do="skill-preview:${i.id}" class="skill-card ${recommended.has(i.id)?'picked':''}">
     <span class="skill-icon">${icon(i.icon,18)}</span><span class="skill-copy">
     <strong>${esc(i.title)}${label?`<span class="skill-tag ${i.status}">${label}</span>`:''}</strong>
     <small>${esc(skillTitle(i))}</small></span>${icon('chevron-right',16)}</button>`
   }).join('')||paragraph('Каталог недоступен. Проверь папку проекта и повтори попытку.')}</div>`
 }
 popup('Навыки · '+p.name,skillTabs(items,tab)+(error?paragraph('Не удалось прочитать навыки. '+esc(error)):(tab==='local'?local():library())),true)
 modal.classList.add('skills-modal')
}
function previewSkill(id){
 const p=project(),item=projectCatalog(p).find(i=>i.id===id)
 if(!item)return
 const ctx=contextActive(contextView)?contextView:null
 const origin=ctx?'context':$('#skill-catalog')&&modal.open?'catalog':'draft'
 const text=ctx?.text||drafts.get(activeId())||''
 const matched=suggestedSkills(p,text,ctx?.t).some(s=>s.id===id)
 const hidden=p.hiddenSkills?.includes(id)
 const available=item.status==='available'
 const explanation=matched?`<div class="skill-reason">${icon('sparkles',16)}<div><strong>Почему этот навык</strong><p>${esc(item.reason)}</p></div></div>`:''
 const state=available?'':item.status==='installed'?`<p class="skill-success">${icon('circle-check',16)}Установлен в проекте. Оркестратор подберёт его для подходящих задач.</p>`:
  '<p class="ctx-warning">Конфликт имени, содержимого или пути. Herness не установит и не подключит этот навык. Существующие файлы останутся на месте.</p>'
 popup('Навык проекта',`<div id="skill-detail">
  <div class="skill-scroll">
   <div class="skill-hero"><span class="skill-icon">${icon(item.icon,23)}</span><div><h3>${esc(item.title)}</h3><span>${esc(item.id)}</span></div></div>
   ${explanation||`<p class="skill-intro">${esc(skillTitle(item))}</p>`}${state}
   <div class="skill-spec">
    <strong>${icon('package',16)}Источник</strong><div>Встроенный каталог Herness<small>Только текст · без скриптов и загрузок</small></div>
    <strong>${icon('folder',16)}Папка проекта</strong><div>${esc(p.cwd)}<small>${esc(item.path)}</small></div>
    <strong>${icon('shield-check',16)}Доступ</strong><div>При установке создаётся один файл и нужные папки. Файл может попасть в Git.<small>При работе навык использует права текущей задачи. Дополнительных разрешений не получает.</small></div>
   </div>
   <button class="skill-toggle" data-do="skill-text" aria-expanded="false" aria-controls="skill-body">${icon('file-text',16)}Инструкции SKILL.md${icon('chevron-down',15)}</button>
   <div class="skill-source" hidden><pre id="skill-body"></pre><small>SHA-256 · ${esc(item.sha256)}</small></div>
  </div>
  <div class="skill-notice" role="status" hidden></div>
  <div class="skill-actions">
   ${available?`<button class="skill-mute" data-do="${hidden?'skill-show':'skill-hide'}">${hidden?'Вернуть подсказку':'Не предлагать в проекте'}</button>`:''}
   <button class="plain" data-do="skill-back">Назад</button>
   ${available?`<button class="primary" data-do="skill-install">${icon('arrow-down-to-line',15)}Установить в проект</button>`:''}
  </div></div>`,true)
 modal.classList.add('skills-modal','skill-modal-detail')
 $('#skill-body').textContent=item.body
 skillView={p,item,origin,ctx,panel:$('#skill-detail'),busy:false}
}
function returnFromSkill(v,installed=false){
 const {ctx,origin,p,item}=v
 refreshSkillSuggestion()
 if(origin==='context'){
  if(installed){
   // Append only the newly approved item. Never rerun auto-selection over the user's draft.
   const selected=ctx.plan.items.filter(i=>i.kind==='skill'&&i.on)
   const attach=selected.length<5
   ctx.plan.items.push({kind:'skill',value:item.id,on:attach})
   ctx.skillMessage=attach?'«'+item.title+'» добавлен к запросу.':'Установлено. Для этого запроса уже выбрано пять навыков.'
  }
  popup('Контекст запроса','<div id="ctx-panel"></div>',true)
  modal.classList.add('context-modal')
  ctx.panel=$('#ctx-panel')
  drawContext(ctx,true)
  return
 }
 if(origin==='catalog')return skillsDialog('catalog')
 dismiss()
 $('#input')?.focus()
 if(installed)notice('Навык «'+item.title+'» установлен для проекта '+p.name)
}
function skillNotice(text){
 const note=$('.skill-notice')
 note.textContent=text;note.hidden=false
}
async function confirmSkill(v){
 const {p,item}=v
 if(item.status!=='available')return
 v.busy=true
 const buttons=modal.querySelectorAll('button')
 for(const b of buttons)b.disabled=true
 skillNotice('Подтверди установку в системном окне.')
 try{
  const approved=await invoke('install_skill',{cwd:p.cwd,id:item.id,sha256:item.sha256})
  if(!approved){
   if(skillOpen(v))skillNotice('Установка отменена. Проект не изменён.')
   return
  }
  await getSkills(p)
  if(!skillOpen(v))return
  const verified=projectCatalog(p).some(s=>s.id===item.id&&s.status==='installed'&&s.sha256===item.sha256)
  if(!verified||!catalog[p.id]?.includes(item.id))throw Error('Файл создан, но проверка не прошла. Обнови каталог.')
  return returnFromSkill(v,true)
 }catch(e){
  if(skillOpen(v))skillNotice(String(e))
 }finally{
  v.busy=false
  for(const b of buttons)b.disabled=false
 }
}
async function skillAction(cmd,id){
 if(cmd==='skill-catalog')return skillsDialog('catalog')
 if(cmd==='skill-preview')return previewSkill(id)
 const v=skillView
 if(!skillOpen(v)||v.busy)return
 if(cmd==='skill-text'){
  const source=$('.skill-source'),button=$('[data-do="skill-text"]')
  source.hidden=!source.hidden
  button.setAttribute('aria-expanded',String(!source.hidden))
  if(!source.hidden)button.scrollIntoView({block:'start'})
  return
 }
 if(cmd==='skill-install')return confirmSkill(v)
 if(cmd==='skill-hide'||cmd==='skill-show'){
  const hidden=new Set(v.p.hiddenSkills||[])
  if(cmd==='skill-hide')hidden.add(v.item.id)
  else hidden.delete(v.item.id)
  v.p.hiddenSkills=[...hidden]
  await persist()
 }
 if(skillOpen(v))return returnFromSkill(v)
}
modal.addEventListener('cancel',e=>{
 if(!skillOpen(skillView))return
 if(skillView.busy||skillView.ctx)e.preventDefault()
 if(!skillView.busy&&skillView.ctx)returnFromSkill(skillView)
})
modal.addEventListener('close',()=>{if(!modal.open)skillView=null})
