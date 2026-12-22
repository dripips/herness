// Only local project/task IDs and a short status are recorded. The system sees only the event kind.
const eventLabels = {
  done: ['Задача выполнена','circle-check'],
  error: ['Ошибка выполнения','circle-x'],
  question: ['Вопрос агента','message-square'],
  approval: ['Запрос разрешения','shield-check']
}

function inboxInit(){
  if(!Array.isArray(db.inbox))db.inbox=[]
  const settings=db.inboxSettings||{}
  db.inboxSettings={
    name:typeof settings.name==='string'?settings.name.slice(0,40):'',
    desktop:settings.desktop===true,
    questionsOnly:settings.questionsOnly===true
  }
}
function deviceName(){
  return db.inboxSettings?.name||(platform==='macOS'?'Мой Mac':'Мой ПК')
}
function inboxCount(){
  return (db.inbox||[]).filter(e=>!e.read).length
}
function inboxRead(taskId){
  let changed=false
  for(const entry of db.inbox||[]){
    if(entry.taskId===taskId&&!entry.read){entry.read=true;changed=true}
  }
  if(changed)inboxRefresh()
}

function inboxEntries(){
  const tasks=new Map()
  for(const p of db.projects){
    for(const t of p.tasks)tasks.set(t.id,{p,t})
  }
  const seen=new Set()
  return db.inbox.map(event=>{
    const ref=tasks.get(event.taskId)
    if(!ref||ref.p.id!==event.projectId)return {event}
    const waiting=ref.t.state==='waiting'&&!seen.has(event.taskId)
    seen.add(event.taskId)
    return {...ref,event,waiting}
  })
}
async function inboxPush(p,t,kind,text){
  if(!Object.hasOwn(eventLabels,kind))return
  if(!db.inboxSettings)inboxInit()
  const id=crypto.randomUUID?.()||Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
  db.inbox.unshift({id,projectId:p.id,taskId:t.id,at:Date.now(),kind,
    summary:String(text||'').trim().slice(0,360),read:false})
  // Pending questions stay reachable even when many unrelated jobs finish.
  if(db.inbox.length>150){
    db.inbox=inboxEntries().filter((item,i)=>i<150||item.waiting).map(item=>item.event)
  }
  inboxRefresh()
  const notify=db.inboxSettings.desktop
  // A notification failure must never turn a completed Codex request into a failed one.
  await persist().catch(()=>{})
  if(notify&&db.inboxSettings.desktop&&(!db.inboxSettings.questionsOnly||kind==='question'||kind==='approval')){
    try{await invoke('desktop_notify',{kind})}
    catch{notice('Не удалось показать уведомление. Проверь настройки '+platform+'.')}
  }
}

function inboxRefresh(){
  refreshBadges()
  const panel=modal.open&&modal.querySelector('#inbox-panel')
  if(!panel)return
  const focused=document.activeElement?.dataset.do
  const scroll=panel.querySelector('.inbox-feed')?.scrollTop||0
  panel.innerHTML=inboxBody(panel.dataset.filter)
  panel.querySelector('.inbox-feed').scrollTop=scroll
  if(focused){
    const target=Array.from(panel.querySelectorAll('button')).find(b=>b.dataset.do===focused&&!b.disabled)
      ||panel.querySelector('[aria-pressed=true]')
    target?.focus({preventScroll:true})
  }
}
function inboxRow({event,p,t,waiting}){
  const {kind,at,read,id,summary}=event
  const [label,symbol]=eventLabels[kind]||['Событие','bell']
  const date=new Date(at)
  const time=date.toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})
  const context=t?esc(p.name)+' · '+esc(t.id):'Задача недоступна'
  const title=waiting?(kind==='approval'?'Нужно разрешение':'Нужен ответ'):label
  const change=read?'Отметить непрочитанным':'Отметить прочитанным'
  return `<div class="inbox-row ${read?'':'unread'}">
    <button class="inbox-link" data-do="inbox-jump:${esc(id)}" ${t?'':'disabled'}>
      <span class="inbox-icon ${waiting?'question':esc(kind)}">${icon(symbol,17)}</span>
      <span class="inbox-copy">
        <span class="inbox-meta"><small class="cut">${context}</small><time>${esc(time)}</time></span>
        <strong>${title}${t?' · '+esc(t.title):''}</strong>
        ${summary&&summary!==label?'<small class="inbox-preview">'+esc(summary)+'</small>':''}
      </span>
    </button>
    <button class="ib" data-do="inbox-toggle:${esc(id)}" title="${change}" aria-label="${change}">${read?icon('check',16):'<span class="inbox-dot"></span>'}</button>
  </div>`
}
function inboxDevice(cmd){
  return `<button class="inbox-device" data-do="${cmd}">
    <span class="hardware">${icon(platform==='macOS'?'laptop':'monitor',20)}</span>
    <span><b class="cut">${esc(deviceName())}</b><small>Это устройство · ${esc(platform)}</small></span>
    ${icon(cmd==='inbox-rename'?'pencil':'chevron-right',16)}
  </button>`
}
function inboxBody(filter){
  const entries=inboxEntries(), unread=inboxCount()
  const waiting=entries.filter(item=>item.waiting)
  const visible=filter==='waiting'?waiting:filter==='unread'?entries.filter(item=>!item.event.read):entries
  const [title,hint]={
    all:['Событий пока нет','Здесь появятся вопросы агентов, результаты и ошибки по всем проектам.'],
    waiting:['Никто не ждёт ответа','Если агенту понадобится твоё решение, вопрос появится здесь.'],
    unread:['Всё прочитано','Следующее событие появится в этом списке.']
  }[filter]
  const filters=[['all','Все',null],['unread','Новые',unread],['waiting','Ждут ответа',waiting.length]]
  return `<div class="inbox-toolbar">
    <div class="seg" role="group" aria-label="Фильтр событий">
      ${filters.map(([v,name,count])=>`<button aria-pressed="${v===filter}" data-do="inbox-filter:${v}">${name}${count?'<b>'+count+'</b>':''}</button>`).join('')}
    </div>
    <div class="inbox-controls">
      ${unread?ib('inbox-read-all','check-check','Отметить все события прочитанными'):''}
      ${ib('inbox-settings',db.inboxSettings.desktop?'bell':'bell-off','Настроить уведомления')}
    </div>
  </div>
  <div class="inbox-feed">
    ${visible.length?visible.map(inboxRow).join(''):`<div class="inbox-empty">${icon('inbox',28)}<b>${title}</b><small>${hint}</small></div>`}
  </div>
  ${inboxDevice('inbox-settings')}`
}
function inboxOpen(filter='all'){
  popup('События',`<section id="inbox-panel" data-filter="${filter}">${inboxBody(filter)}</section>`,true)
}

function inboxSettings(){
  const settings=db.inboxSettings
  const toggle=(key,name,hint)=>`<div class="inbox-setting">
    <span><b>${name}</b><small>${hint}</small></span>
    <button class="inbox-switch" role="switch" aria-label="${name}" aria-checked="${settings[key]}" data-do="inbox-pref:${key}"></button>
  </div>`
  popup('Уведомления и устройство',
    inboxDevice('inbox-rename')+
    toggle('desktop','Системные уведомления','Показывать уведомления на этом компьютере, пока работает Herness. Содержимое задач скрыто.')+
    (settings.desktop?toggle('questionsOnly','Только вопросы и разрешения','Результаты и ошибки останутся в разделе «События».'):'')+
    option('inbox-test','Проверить уведомления','Отправить одно тестовое уведомление на этот компьютер.','bell')+
    '<small id="inbox-test-status" role="status"></small>'+
    '<p class="footnote">События и настройки хранятся на этом компьютере. Видимость уведомлений зависит от настроек '+esc(platform)+'.</p>'+
    '<div class="end">'+action('inbox-open','К событиям')+'</div>')
}
function inboxRename(){
  popup('Имя устройства',
    '<label class="portable-field">Как показывать в Herness<input id="inbox-device-name" maxlength="40" value="'+esc(deviceName())+'"></label>'+
    paragraph('Имя изменится только в этом приложении. Системное имя компьютера останется прежним.')+
    actions('inbox-save-name','Сохранить','inbox-settings','Отмена'))
  $('#inbox-device-name').select()
}

async function inboxAction(cmd,arg){
  if(!db.inboxSettings)inboxInit()
  switch(cmd){
    case 'inbox-open':return inboxOpen()
    case 'inbox-filter':if(['all','unread','waiting'].includes(arg))inboxOpen(arg);return
    case 'inbox-settings':return inboxSettings()
    case 'inbox-rename':return inboxRename()
    case 'inbox-save-name':{
      const field=$('#inbox-device-name'), name=field.value.trim()
      if(!name){field.value='';field.focus();field.placeholder='Введи имя устройства';return}
      db.inboxSettings.name=name
      await persist()
      render()
      if(modal.open&&field.isConnected)inboxSettings()
      return
    }
    case 'inbox-pref':{
      if(!['desktop','questionsOnly'].includes(arg))return
      db.inboxSettings[arg]=!db.inboxSettings[arg]
      inboxSettings()
      modal.querySelector('[data-do="inbox-pref:'+arg+'"]')?.focus()
      await persist()
      return
    }
    case 'inbox-test':{
      const status=$('#inbox-test-status')
      const test=modal.querySelector('[data-do="inbox-test"]')
      test.disabled=true
      status.textContent='Отправляю…'
      try{
        await invoke('desktop_notify',{kind:'test'})
        status.textContent='Запрос отправлен. Если уведомления нет, проверь системные настройки.'
      }catch{
        status.textContent='Не удалось отправить уведомление. Проверь разрешения Herness в настройках '+platform+'.'
      }finally{test.disabled=false}
      return
    }
    case 'inbox-jump':{
      const ref=inboxEntries().find(item=>item.event.id===arg)
      if(!ref?.t){inboxRefresh();return}
      await selectTask(ref.t.id)
      return
    }
    case 'inbox-toggle':{
      const entry=db.inbox.find(e=>e.id===arg)
      if(!entry)return
      entry.read=!entry.read
      break
    }
    case 'inbox-read-all':
      for(const entry of db.inbox)entry.read=true
      break
    default:return
  }
  inboxRefresh()
  await persist()
}
