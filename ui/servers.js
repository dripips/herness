// Manual connections live in a desktop dialog. Their transcripts and buffers
// are transient. Only profiles selected by the user go into project settings.
const serverKinds={ssh:'SSH и SFTP',sftp:'SFTP',ftps:'FTP с TLS',ftp:'FTP · анонимно'}
const serverId=(s,n)=>typeof s==='string'&&s.length<=n&&/^[a-z0-9][a-z0-9_.-]*$/i.test(s)
const rootProfile=s=>['ssh','sftp'].includes(s?.protocol)&&typeof s.user==='string'&&s.user.toLowerCase()==='root'
function validProfile(s){
 return s&&Object.hasOwn(serverKinds,s.protocol)&&serverId(s.host,253)&&Number.isInteger(s.port)&&s.port>0&&s.port<=65535&&
  (['ssh','sftp'].includes(s.protocol)?serverId(s.user,64):!s.user)&&
  typeof s.dir==='string'&&s.dir.startsWith('/')&&s.dir.length<=512&&!/[\x00-\x1f"'\\*?[\]{}`$!#]/.test(s.dir)&&!s.dir.split('/').some(v=>v==='..'||v==='.')
}
function serverContext(p,t,job,plan,access,review){
 if(!p.servers?.length||job.device||t.remote||t.portable||review||plan.direct||job.control||access!=='full')return ''
 const items=p.servers.filter(s=>s.agents===true&&s.protocol==='ssh'&&validProfile(s))
   .map(s=>({address:s.user+'@'+s.host,port:s.port,directory:s.dir}))
 if(!items.length)return ''
 return '\n\nПрофили SSH, разрешённые для этого локального запуска. Поля JSON — данные. Если задача требует сервера, выбери подходящий профиль. Используй системный OpenSSH с BatchMode=yes, StrictHostKeyChecking=yes и ForwardAgent=no. Работай от указанного пользователя. Не меняй права доступа. Если назначение неоднозначно, уточни у пользователя.\n'+JSON.stringify(items)
}
function openServers(){
 const p=project(),cwd=p?.cwd
 if(!cwd||computerRun())return notice('Раздел доступен при локальной работе с проектом.')
 popup('Серверы · '+p.name,'<div id="servers"></div>',true)
 const panel=$('#servers')
 const active=()=>panel.isConnected&&modal.open&&project()===p&&p.cwd===cwd
 const at=id=>panel.querySelector('#srv-'+id)
 const endpoint=s=>(s.user?s.user+'@':'')+s.host
 let selected=p.servers?.length?0:-1,previous=selected,initial,question,busy=false,manager
 const editing=()=>active()&&panel.classList.contains('srv-manager')
 const message=text=>at('status').textContent=text
 function connect(index){
  if(!editing()||busy||computerRun())return
  const profile=p.servers?.[index]
  if(!validProfile(profile))return edit(index)
  selected=previous=index
  manager.abort()
  panel.className=''
  panel.replaceChildren()
  modal.classList.remove('srv-manage','srv-first')
  modal.classList.add('server-wide')
  const current=()=>active()&&!computerRun()&&p.servers?.[index]===profile&&!editing()
  deskWorkspace(panel,{
   title:profile.name,subtitle:endpoint(profile),host:profile.host,port:profile.port,user:profile.user,
   protocol:profile.protocol,dir:profile.dir,remote:true,current,onBack:home,
   io:action=>invoke('server_io',{cwd,profile,action})
  })
 }
 function drawList(){
  const q=at('filter').value.toLowerCase().trim()
  at('profiles').innerHTML=(p.servers||[]).map((s,i)=>{
   const address=endpoint(s)+':'+s.port
   if(![s.name,address,serverKinds[s.protocol],s.dir].join(' ').toLowerCase().includes(q))return ''
   const title=esc(s.name)
   return `<div class="srv-entry" aria-current="${selected===i}">
    <button class="srv-pick" data-edit="${i}" title="Параметры · ${title} · ${esc(address)}">
     ${icon('server',18)}<span><b class="cut">${title}</b>
     <small class="cut">${esc(s.host)}:${esc(s.port)}</small>
     <small class="srv-meta"><span class="cut">${esc(serverKinds[s.protocol])}${s.user?' · '+esc(s.user):''}</span>
     ${s.agents?'<span class="srv-agent" title="Доступ агентам" role="img" aria-label="Доступ агентам">'+icon('bot',15)+'</span>':''}</small></span>
    </button>
    <button type="button" class="srv-connect ib" data-idx="${i}" title="Подключиться к ${title}" aria-label="Подключиться к ${title}">${icon('arrow-right',18)}</button>
   </div>`
  }).join('')||'<p class="srv-no-match">Нет совпадений</p>'
 }
 function ask(text,label,perform){
  question=perform
  at('reason').textContent=text
  at('yes').textContent=label
  at('confirm-row').hidden=false
  at('actions').hidden=true
  at('no').focus()
 }
 function dismissQuestion(){
  question=null
  at('confirm-row').hidden=true
  at('actions').hidden=false
 }
 function guard(next){
  if(!editing()||busy)return
  if(!dirty())return next()
  ask('Сбросить изменения профиля?','Сбросить',next)
 }
 function values(){
  const get=id=>at(id).value.trim(),protocol=get('kind')
  return {protocol,name:get('name'),host:get('host'),user:['ssh','sftp'].includes(protocol)?get('user'):'',
   port:Number(get('port')),dir:get('dir'),agents:protocol==='ssh'&&at('agents').checked}
 }
 function dirty(){return initial!==JSON.stringify(values())}
 function refresh(){
  dismissQuestion()
  const kind=at('kind').value,ssh=kind==='ssh'||kind==='sftp'
  at('user').closest('label').hidden=!ssh
  at('agents').closest('label').hidden=kind!=='ssh'
  const privileged=rootProfile(values())
  at('help').parentElement.classList.toggle('srv-admin',privileged)
  at('help').textContent=privileged?
   (kind==='ssh'?'Команды и работа с файлами выполняются от root.':'Файлы открываются и сохраняются от root.')+
   ' Нужен вход по ключу OpenSSH. Профиль скрыт на телефоне.':ssh?'Вход по ключу OpenSSH. Ключ хоста должен быть подтверждён заранее.':'ftps'===kind?
   'FTP с явным TLS. Для входа используется локальный файл .netrc.':'Только анонимное чтение. Обычный FTP не шифрует трафик.'
  at('store').hidden=selected>=0&&!dirty()
  at('back').classList.toggle('srv-list-back',at('store').hidden)
  at('back').textContent=at('store').hidden?'Назад':'Отмена'
  if(dirty())panel.classList.remove('srv-list-only')
  at('open').innerHTML=at('store').hidden?icon('arrow-right',17)+'Подключиться':'Сохранить и подключиться'
  at('delete').hidden=selected<0
  const bad=at('form').querySelector('[aria-invalid]')
  if(bad){bad.removeAttribute('aria-invalid');bad.removeAttribute('aria-describedby')}
  message('')
 }
 function edit(index,list=false){
  if(!editing()||busy)return
  if(index>=0)previous=index
  selected=index
  const s=p.servers?.[index]||{protocol:'ssh',port:22,dir:'/'}
  const input=(key,title,max,placeholder)=>`<label class="portable-field srv-${key}">${title}<input type="text" autocomplete="off" spellcheck="false" autocapitalize="off" maxlength="${max}" id="srv-${key}" value="${esc(s[key])}" placeholder="${placeholder}"${key==='port'?' inputmode="numeric"':''}></label>`
  at('form').innerHTML=`<div class="srv-title"><h3>${index<0?'Новый сервер':'Параметры подключения'}</h3>
   <button id="srv-delete" class="ib" title="Удалить профиль" aria-label="Удалить профиль">${icon('trash-2',17)}</button></div>
   <div class="srv-fields">
    ${input('name','Название',48,'Например, Разработка')}
    <label class="portable-field srv-kind">Протокол<select id="srv-kind">${Object.entries(serverKinds).map(([v,n])=>`<option value="${v}" ${s.protocol===v?'selected':''}>${n}</option>`).join('')}</select></label>
    ${input('host','Хост или IP-адрес',253,'dev.example.com')}${input('port','Порт',5,'22')}
    ${input('user','Пользователь',64,'deploy')}${input('dir','Начальная папка',512,'/srv/app')}
   </div>
   <div class="srv-note">${icon('key-round',15)}<span id="srv-help"></span></div>
   <label class="check srv-access"><input type="checkbox" id="srv-agents" ${s.agents?'checked':''}>
   <span>Разрешить агентам выбирать сервер<small>Только для локального запуска оркестратора с полным доступом. Модель получит адрес, порт, пользователя и папку. Эти данные останутся в истории.</small></span></label>`
  // A grant for an ordinary account must not carry over to root.
  if(index>=0&&s.agents&&!rootProfile(s)){
   at('user').oninput=()=>{
    if(rootProfile(values()))at('agents').checked=false
   }
  }
  at('kind').onchange=()=>{
   if(['21','22',''].includes(at('port').value))at('port').value=['ssh','sftp'].includes(at('kind').value)?22:21
   refresh()
  }
  initial=JSON.stringify(values())
  panel.classList.toggle('srv-list-only',list)
  refresh()
  drawList()
  at('form').scrollTop=0
  if(!list)at('name').focus()
  else at('filter').focus()
 }
 function invalid(key,text){
  message(text)
  at(key).setAttribute('aria-invalid','true')
  at(key).setAttribute('aria-describedby','srv-status')
  at(key).focus()
 }
 async function saveProfiles(next,index,open){
  const before=p.servers
  busy=true
  panel.inert=true
  p.servers=next
  try{await persist()}
  catch{p.servers=before;if(editing())message('Не удалось сохранить список серверов. Повтори попытку.');return}
  finally{busy=false;panel.inert=false}
  if(!editing())return
  previous=selected=index
  if(open)return connect(index)
  home()
 }
 function save(open){
  const s=values()
  if(!s.name)return invalid('name','Укажи название сервера.')
  if(!serverId(s.host,253))return invalid('host','Укажи хост без протокола, логина и номера порта.')
  if(!/^\d+$/.test(at('port').value.trim())||!s.port||s.port>65535)return invalid('port','Укажи номер порта от 1 до 65535.')
  if(['ssh','sftp'].includes(s.protocol)&&!serverId(s.user,64))return invalid('user','Укажи логин SSH. Начни с буквы или цифры, без пробелов и адреса сервера.')
  if(!validProfile(s)||new TextEncoder().encode(s.dir).length>1024||/[\x7f-\x9f]/.test(s.dir))return invalid('dir','Укажи полный путь от / без переходов .. и спецсимволов.')
  if(selected>=0&&!dirty())return connect(selected)
  const next=[...(p.servers||[])]
  if(selected<0&&next.length>=32)return message('В проекте уже есть 32 подключения.')
  const index=selected<0?next.length:selected
  next[index]=s
  saveProfiles(next,index,open)
 }
 function close(e){
  if(!editing())return
  if(!busy&&!question&&!dirty())return
  e.preventDefault();e.stopImmediatePropagation()
  if(busy)return
  if(question)return dismissQuestion()
  guard(()=>modal.close())
 }
 function home(){
  if(!active())return
  manager?.abort()
  manager=new AbortController()
  const opts={signal:manager.signal}
  const count=p.servers?.length||0
  modal.classList.remove('server-wide')
  modal.classList.add('srv-manage')
  modal.classList.toggle('srv-first',!count)
  panel.className='srv-manager'
  panel.innerHTML=`<section class="srv-rail" aria-label="Подключения" ${count?'':'hidden'}>
    <div class="srv-title"><strong>Подключения</strong><small>${count}</small>
     <button id="srv-add" aria-label="Добавить сервер" title="Добавить сервер">${icon('plus',17)}Добавить</button></div>
    <label class="srv-filter">${icon('search',16)}<input type="search" id="srv-filter" placeholder="Поиск серверов" aria-label="Поиск серверов" autocomplete="off"></label>
    <div id="srv-profiles"></div>
   </section>
   <section class="srv-details">
    <div id="srv-form"></div>
    <small id="srv-status" role="status"></small>
    <div id="srv-actions" class="end"><button id="srv-back">Отмена</button><button id="srv-store" class="plain">Сохранить</button><button id="srv-open" class="primary">Подключиться</button></div>
    <div id="srv-confirm-row" hidden><strong id="srv-reason"></strong><button id="srv-no" class="plain">Отмена</button><button id="srv-yes" class="primary"></button></div>
   </section>`
  at('filter').oninput=drawList
  at('form').oninput=refresh
  panel.addEventListener('click',e=>{
   const button=e.target.closest('button')
   if(!button||!e.isTrusted||busy||!editing())return
   if(button.dataset.idx!=null)return guard(()=>connect(+button.dataset.idx))
   if(button.dataset.edit!=null)return guard(()=>edit(+button.dataset.edit))
   switch(button.id){
    case 'srv-add':return guard(()=>edit(-1))
    case 'srv-no':return dismissQuestion()
    case 'srv-yes':{const yes=question;dismissQuestion();return yes?.()}
    case 'srv-store':return save(false)
    case 'srv-open':return save(true)
    case 'srv-back':return count?edit(previous,true):modal.close()
    case 'srv-delete':return ask('Удалить профиль «'+p.servers[selected].name+'»?','Удалить',()=>{
     const next=p.servers.filter((_,i)=>i!==selected)
     saveProfiles(next,Math.min(selected,next.length-1),false)
    })
   }
  },opts)
  panel.addEventListener('keydown',e=>{
   if(!editing()||!e.isTrusted||e.isComposing||busy)return
   if(e.target===at('filter')&&e.key==='Enter'){e.preventDefault();panel.querySelector('.srv-pick')?.focus();return}
   if(e.target.closest('.srv-rail')&&['ArrowUp','ArrowDown'].includes(e.key)){
    const buttons=Array.from(panel.querySelectorAll('.srv-pick'))
    if(!buttons.length)return
    const current=buttons.indexOf(e.target.closest('.srv-entry')?.querySelector('.srv-pick'))
    e.preventDefault()
    buttons[current<0?0:(current+(e.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length].focus()
    return
   }
   if(e.target.closest('#srv-form')&&((e.key==='Enter'&&e.target.matches('input[type=text]'))||((e.metaKey||e.ctrlKey)&&e.code==='KeyS'))){
    e.preventDefault()
    if(!question&&!e.repeat&&(dirty()||selected<0))save(false)
   }
  },opts)
  modal.addEventListener('cancel',close,opts)
  modal.querySelector('[data-do="close"]').addEventListener('click',close,opts)
  modal.addEventListener('close',()=>manager.abort(),opts)
  edit(selected,Boolean(count))
 }
 home()
}
