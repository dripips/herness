// Standalone design preview. All device state stays in this page.
const devices={
 pc:{label:'Рабочий ПК',os:'Windows',icon:'monitor',online:true,projects:['box','hern','studio']},
 mac:{label:'MacBook Pro',os:'macOS',icon:'laptop',online:true,projects:['hern','box']}
}
const names={box:'DEMO SHOP',hern:'Herness',studio:'Студия'}
const runs=new Map(), drafts=new Map(), feed=[]
let screen='home',device='pc',projectId='box',toastTimer,seq=0,opened=null
const root=$('#workspace'),key=()=>device+'/'+projectId
const current=()=>opened||runs.get(key())
const nav=(a,text,i)=>`<button data-act="${a}" class="${(screen==='events'?'events':'home')===a?'selected':''}">${icon(i,20)}${text}${a==='events'&&feed.some(n=>!n.read)?'<b class="badge"></b>':''}</button>`
function bar(){
 const back=screen==='home'?'':screen==='chat'?'back':'home'
 return `<header>${back?' <button class="back" data-act="'+back+'" aria-label="Назад">'+icon('chevron-left',21)+'</button>':''}
 <div class="brand">${mark('logo',26)}Herness</div><span class="tag">Макет</span>
 <button class="bell" aria-label="События" data-act="events">${icon('bell',20)}${feed.some(n=>!n.read)?'<b class="badge"></b>':''}</button></header>`
}
const stamp=d=>`<span class="online ${d.online?'':'off'}"><i></i>${d.online?'В сети':'Не в сети'}</span>`
function home(){
 return `<h1>Компьютеры</h1><p class="lead">Где запустить задачу?</p>
 ${Object.entries(devices).map(([id,d])=>`<div class="tile">
 <button class="device" data-act="device:${id}" ${d.online?'':'disabled'}>
 <span class="symbol">${icon(d.icon,26)}</span><span class="detail"><strong>${d.label}</strong><small>${d.os} · ${d.projects.length} проекта</small></span>${icon('chevron-right')}</button>
 <div class="line">${stamp(d)}<button data-act="toggle:${id}">${d.online?'Показать офлайн':'Вернуть в сеть'}</button></div>
 </div>`).join('')}
 <h2>Последние события</h2>${feed.length?entries(feed.slice(0,3)):'<div class="empty">'+icon('inbox',22)+'<span>Вопросы и результаты появятся здесь</span></div>'}
 <p class="note">Это демонстрация. Компьютеры и проекты вымышлены. Запросы остаются на этой странице.</p>`
}
function projects(){
 const d=devices[device]
 return `<button data-act="home" class="location">${icon(d.icon)}${d.label} ${stamp(d)}</button>
 <h1>Проекты</h1><p class="lead">Выбери рабочую папку</p>
 <div class="tile">${d.projects.map(id=>{
 const run=runs.get(device+'/'+id)
 return `<button class="project" data-act="project:${id}"><span class="symbol">${id==='hern'?mark('logo',22):icon(id==='box'?'box':'layers',21)}</span>
 <span class="detail"><strong>${names[id]}</strong><small>${run?label(run.state):'Новая задача'}</small></span>${icon('chevron-right')}</button>`
 }).join('')}</div>
 <div class="info">${icon('shield-check',18)}<span>Задача выполняется на выбранном компьютере. Список доступных папок настраивается на нём.</span></div>`
}
function label(state){
 return {busy:'В работе',ask:'Нужен ответ',done:'Задача завершена',stop:'Остановлено'}[state]
}
function chat(){
 const d=devices[device],run=current()
 return `<div class="context"><button data-act="home">${icon(d.icon,16)}${d.label} ${icon('chevron-down',13)}</button>${stamp(d)}</div>
 <h1>${names[projectId]}</h1>
 <p class="lead">${run?label(run.state):'Новая задача'}</p>
 ${run?`<div class="bubble">${esc(run.text)}</div>
 <div class="agent">${mark('lead',20)}Оркестратор <small>${d.os}</small></div>
 ${run.answer?`<div class="chosen">${icon('check',15)}${esc(run.answer)}</div>`:''}
 ${run.state==='busy'?`<div class="pending">${icon('loader-circle',18)} ${run.answer?'Выполняю задачу…':'Анализирую запрос…'}</div>`:''}
 ${run.state==='ask'?`<section class="tile ask"><div class="kicker">${icon('message-square',15)}Вопрос агента</div>
 <strong>Как проверить результат?</strong>
 ${choices.map((v,i)=>`<button data-act="answer:${i}">${v}${icon('arrow-right',16)}</button>`).join('')}
 </section>`:''}
 ${run.state==='done'?`<div class="tile result">${icon('circle-check',20)}<div><strong>Готово на ${d.label}</strong><p>Демонстрация завершена. В приложении здесь будет отчёт агента о работе и проверках.</p></div></div>`:''}
 ${run.state==='stop'?'<p class="lead">Запуск прерван.</p>':''}`:
 `<div class="welcome">${mark('lead',44)}<h2>Что поручить агенту?</h2>
 <button data-act="example">Добавь тёмную тему для настроек ${icon('arrow-up-right',16)}</button></div>`}`
}
function composer(){
 const run=current()
 if(opened&&opened!==runs.get(key()))return '<div class="foot"><button class="stop" data-act="project:'+projectId+'">Перейти к текущей задаче</button></div>'
 if(run&&['busy','ask'].includes(run.state))return '<div class="foot"><button class="stop" data-act="stop">'+icon('square',14)+'Остановить</button></div>'
 return `<div class="foot"><div class="composer">
 <textarea rows="2" maxlength="1600" id="message" aria-label="Запрос" placeholder="Напиши оркестратору…">${esc(drafts.get(key())||'')}</textarea>
 <div class="context">${icon('shield-check',15)}Рабочая папка<button class="send" data-act="send" aria-label="Отправить">${icon('arrow-up',19)}</button></div>
 </div></div>`
}
function entries(list){
 return '<div class="tile">'+list.map(item=>`<button class="entry" data-act="jump:${item.id}">
 <span class="symbol ${item.kind}">${icon(item.kind==='ask'?'message-square':'circle-check',19)}</span>
 <span class="detail"><strong>${item.kind==='ask'&&item.run.state!=='ask'?'Вопрос закрыт':label(item.kind)}</strong><small>${devices[item.device].label} · ${names[item.project]}</small></span>
 ${item.read?'':'<i></i>'}${icon('chevron-right',16)}</button>`).join('')+'</div>'
}
function events(){
 return '<h1>События</h1><p class="lead">Со всех компьютеров</p>'+(feed.length?entries(feed):'<div class="empty">'+icon('bell',20)+'Событий пока нет</div>')
}
function draw(){
 root.innerHTML=bar()+'<main>'+({home,projects,chat,events}[screen])()+'</main>'+
 (screen==='chat'?composer():'<nav>'+nav('home','Компьютеры','monitor')+nav('events','События','bell')+'</nav>')
 if(screen==='chat'&&current())$('main').scrollTop=$('main').scrollHeight
}
const choices=['Запустить тесты','Проверить изменения вручную']
function simulate(run){
 run.state='busy'
 draw()
 setTimeout(()=>{
  if(run.state!=='busy'||runs.get(run.key)!==run)return
  run.state=run.answer?'done':'ask'
  const id=++seq
  feed.unshift({id,run,device:run.device,project:run.project,kind:run.state,read:false})
  draw()
  const toast=$('#toast')
  toast.innerHTML=`<button data-act="jump:${id}">${icon('bell',18)}Herness · ${label(run.state)} ${icon('chevron-right',16)}</button>`
  toast.classList.add('visible')
  clearTimeout(toastTimer)
  toastTimer=setTimeout(()=>toast.classList.remove('visible'),3200)
 },900)
}
function submit(){
 const text=$('#message')?.value.trim()
 if(!text)return $('#message')?.focus()
 if(!devices[device].online||['ask','busy'].includes(current()?.state))return
 const run={key:key(),device,project:projectId,text}
 opened=null;drafts.delete(run.key);runs.set(run.key,run);simulate(run)
}
document.addEventListener('input',e=>{if(e.target.id==='message')drafts.set(key(),e.target.value)})
document.addEventListener('click',e=>{
 const button=e.target.closest('button[data-act]')
 if(!button||button.disabled)return
 const [act,arg]=button.dataset.act.split(':')
 $('#toast').classList.remove('visible')
 switch(act){
 case 'device':device=arg;screen='projects';break
 case 'toggle':{
  const d=devices[arg];d.online=!d.online
  if(!d.online)for(const run of runs.values())if(run.device===arg&&['ask','busy'].includes(run.state))run.state='stop'
  break
 }
 case 'home':case 'events':screen=act;break
 case 'back':screen='projects';break
 case 'project':opened=null;projectId=arg;screen='chat';break
 case 'send':return submit()
 case 'example':$('#message').value=drafts.get(key())||'Добавь тёмную тему для настроек';drafts.set(key(),$('#message').value);$('#message').focus();return
 case 'answer':{
  const run=current()
  if(run?.state!=='ask')return
  feed.filter(item=>item.device===device&&item.project===projectId).forEach(item=>item.read=true)
  run.answer=choices[arg];return simulate(run)
 }
 case 'stop':current().state='stop';break
 case 'jump':{
  const item=feed.find(n=>n.id===Number(arg))
  if(!devices[item.device].online){screen='home';break}
  item.read=true;opened=item.run;device=item.device;projectId=item.project;screen='chat';break
 }
 }
 draw()
})
draw()
