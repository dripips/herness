function side(){
 const p=project();
 return `<aside class="left ${mobilePanel==='left'?'reveal':''}" aria-label="Проекты">
 <header><strong>${mark('logo',30)}Herness</strong>${ib('left','panel-left','Свернуть меню')}</header>
 <nav><button data-do="new" class="new">${icon('plus',18)}Новая задача<kbd>⌥ N</kbd></button>
 <button data-do="search">${icon('search')}Поиск<kbd>⌘ K</kbd></button>
 <button data-do="memory">${icon('brain')}Память проекта</button>
 <button data-do="skills">${icon('blocks')}Навыки${pending()?'<b class="alert">1</b>':''}</button>
 <button data-do="devices">${icon('monitor-smartphone')}Устройства<span class="devices-status"><i class="light ${db.pcOffline?'off':''}"></i>${db.pcOffline?'1':'2'}</span></button></nav>
 <section class="tree">
 <div class="section-label">Проекты${ib('project','plus','Добавить проект')}</div>
 ${db.projects.map(r=>`<button data-do="project:${r.pid}" class="project ${r.pid===p.pid?'current':''}"><span class="picon p${r.pid}">${icon(r.icon,16)}</span><strong class="cut">${esc(r.name)}</strong>${icon(r.pid===p.pid&&!collapsed?'chevron-down':'chevron-right',15)}</button>
 ${r.pid!==p.pid||collapsed?'':`<div class="nested">${r.tasks.map(t=>`<button class="${p.sel===t.id&&view==='chat'?'selected':''}" title="${esc(t.title)}" data-do="task:${t.id}">${stateMark(t.state)}<span class="cut">${esc(t.title)}</span></button>`).join('')}</div>`}`).join('')}
 </section>
 <div class="foot"><button data-do="about">${icon('circle-help')}Как устроено</button>
 <button data-do="settings" class="account"><span class="avatar">ДП</span>Демо-профиль${icon('settings',17)}</button></div></aside>`;
}
function topbar(){
 const t=task();
 return `<header class="top">
 ${ib('left','panel-left','Открыть меню','open-left')}
 <div class="crumb"><button class="cut" data-do="projects">${esc(project().name)}</button><span>/</span><button class="cut" data-do="${view==='board'?'search':'switch'}">${view==='board'?'Задачи':t?.id||'Новая задача'}${icon('chevron-down',14)}</button></div>
 <div class="tools">
 ${view==='chat'?deviceButton(t):''}
 <button class="demo" data-do="about" title="О макете">${icon('mouse-pointer-click',15)} Демо</button>
 <div class="seg">${[['chat','message-square','Чат'],['board','columns-3','Доска']].map(([key,i,name])=>`<button title="${name}" aria-label="${name}" data-do="${key}" aria-pressed="${view===key}">${icon(i,15)}<span>${name}</span></button>`).join('')}</div>
 ${view==='chat'&&t?ib('right','panel-right','Показать или скрыть агентов','panel-btn'):''}</div></header>`
}
function request(t){return `<div class="request"><div class="row"><strong>${icon('blocks')} Новый навык</strong><small>Нужно решение</small></div><p>«Сравнение скриншотов» для проверки фильтров каталога.</p><div class="row"><button class="primary" data-do="approval">Посмотреть запрос</button><button class="plain" data-do="decline">Без установки</button></div></div>`}
function replyHead(time){return `<div class="agent-name">${mark('lead',25)}Оркестратор<time>${time}</time></div>`}
function changes(t){
 return `<details class="diff" open><summary>${icon('chevron-down',14)}Изменения<span class="count">${t.files.length}</span><span class="total">+50 <em>−4</em></span></summary>
 ${t.files.map(([file,a,b],i)=>`<button data-do="file:${i}">${icon('file-code',16)}<span class="cut">${file}</span><span class="diff-num">+${a} ${b?`<em>−${b}</em>`:''}</span>${icon('chevron-right',14)}</button>`).join('')}</details>`
}
function plan(t){return `<ol class="plan">${t.steps.map((s,i)=>`<li class="${i<t.step?'checked':i===t.step?'running':'later'}">${i<t.step?`<span>${icon('check',12)}</span>`:i===t.step?stateMark(t.state):icon('circle-dashed',16)}${esc(s)}</li>`).join('')}</ol>`}
function messages(t){
 return `<div class="inner">
 <div class="heading"><h1>${esc(t.title)}</h1>${label(t)}${ib('more','ellipsis','Действия с задачей')}</div>
 <div class="user-msg">${esc(t.prompt)}</div>
 ${replyHead(t.time)}
 <div class="agent-body">
 <p>${esc(t.reply)}</p>
 ${plan(t)}${t.files?changes(t):''}
 ${t.ask?request(t):''}
 </div>
 ${(t.notes||[]).map(n=>`<div class="user-msg">${esc(n[0])}</div>${replyHead(n[2])}<div class="agent-body"><p>${esc(n[1])}</p></div>`).join('')}
 ${t.state==='done'?`<div class="agent-body"><p class="success">${icon('circle-check',18)}${esc(t.finish)}</p></div>`:''}
 ${t.state!=='done'&&!t.ask?`<div class="sim"><button class="plain" data-do="${t.state==='active'?'finish':'pause'}">${icon('play',14)} ${t.state==='active'?'Показать результат':'Продолжить'}</button></div>`:''}
 ${testReport(t)}
 </div>`;
}
function blank(){return `<div class="empty">${mark('lead',46)}<h1>Что делаем в ${esc(project().name)}?</h1><p>Начни задачу или вернись к предыдущей по номеру.</p>${['Проверь форму заказа на телефоне','Найди причину ошибки синхронизации','Обнови пример в документации'].map((s,i)=>`<button data-do="suggest:${i}">${icon(['scan-eye','search','file-text'][i])}<span>${s}</span>${icon('arrow-up-right',15)}</button>`).join('')}</div>`}
function draftId(){return task()?.id||project().pid}
function composer(t){
 return `<div class="write">${accessNotice(t)}<div class="compose">
 <textarea rows="1" id="input" placeholder="Напиши оркестратору…" aria-label="Сообщение оркестратору" maxlength="4000">${esc(draft[draftId()])}</textarea>
 <div class="row"><button class="target" data-do="switch">${icon('corner-down-right',15)} ${t?.id||'Новая задача'} ${icon('chevron-down',13)}</button>
 <button data-do="mode" class="mode">${icon('sliders-horizontal',15)} ${modes[db.mode]} ${icon('chevron-down',13)}</button>
 ${accessButton(t)}
 <button data-do="send" class="send" title="Отправить" aria-label="Отправить">${icon('arrow-up',19)}</button></div>
 </div><div class="hint">Деморежим · Запросы в Codex не отправляются</div></div>`;
}
function diagram(t){
 const agents=t.people;
 const branching=agents.length===3?'M50 0V14Q50 22 42 22H24Q16.667 22 16.667 30V50 M50 0V50 M50 0V14Q50 22 58 22H76Q83.333 22 83.333 30V50':agents.length===2?'M50 0V14Q50 22 42 22H33Q25 22 25 30V50 M50 0V14Q50 22 58 22H67Q75 22 75 30V50':'M50 0V50';
 return `<div class="graph ${t.state}">
 <button data-do="agent:lead" class="boss">${mark('lead',22)}Оркестратор</button>
 ${agents.length?`<svg class="paths" viewBox="0 0 100 50" preserveAspectRatio="none" aria-hidden="true"><path d="${branching}"/><path class="signals" d="${branching}"/></svg>
 <div class="nodes">${agents.map(a=>`<button data-do="agent:${a}"><span class="gem ${a}">${mark(a,24)}</span><strong>${models[a].name}</strong><small>${models[a].role}</small></button>`).join('')}</div>`:'<div class="solo">Выполнит сам</div>'}</div>`
}
function inspector(t){
 return `<aside class="right ${mobilePanel==='right'?'reveal':''}" aria-label="Детали задачи">
 <div class="group"><div class="section-title"><h2>Агенты</h2><button class="all" data-do="agents">Подробнее ${icon('chevron-right',14)}</button>${ib('right','x','Закрыть панель','mobile-close')}</div>
 ${diagram(t)}
 <button class="activity" data-do="${t.ask?'approval':t.state==='done'?'log':'pause'}">
 ${stateMark(t.state)}<span class="cut">${t.ask?'Нужен ответ':t.state==='active'?(t.id==='BS-142'&&t.step===2?'Luna сверяет результаты':t.steps[t.step]):stages[t.state]}</span>${icon(t.state==='done'||t.ask?'chevron-right':t.state==='paused'?'play':'pause',15)}</button></div>
 <div class="group context"><h2>Контекст задачи</h2>
 ${[['memoryUsed','brain','Память проекта',t.mem.length],['skillsUsed','blocks','Навыки',t.use.length],['log','terminal','Журнал действий','']].map(([a,i,l,n])=>`<button data-do="${a}">${icon(i,17)}${l}<span>${n}</span>${icon('chevron-right',15)}</button>`).join('')}</div>
 <div class="group context hardware-section"><h2>Выполнение</h2>
 <button data-do="devices">${icon(machines[owner(t)].icon,17)}${machines[owner(t)].name}<span>${connected(owner(t))?'В сети':'Не в сети'}</span>${icon('chevron-right',15)}</button>
 <button data-do="remote">${icon('monitor-play',17)}Тесты на ${machines[other(t)].name}<span></span>${icon('chevron-right',15)}</button></div>
 <div class="group quota"><button data-do="limits">
 <span class="row"><strong>Лимит подписки</strong>${icon('info',15)}</span>
 <span class="row small">Остаток на неделю <b>68%</b></span><span class="meter"><i></i></span>
 <span class="small reset">${icon('rotate-ccw',13)}Сброс через 3 дня</span></button></div>
 </aside>`;
}
function board(){
 return `<section class="board"><div class="row"><h1>Задачи проекта</h1><button class="primary" data-do="new">${icon('plus')}Новая задача</button></div>
 <div class="columns">${[['paused','На паузе'],['active','В работе'],['waiting','Ждут решения'],['done','Готово']].map(([state,title])=>{
 const cards=tasks().filter(t=>t.state===state);
 return `<section class="column"><h2>${stateMark(state)}${title}<span class="count">${cards.length}</span></h2>
 ${cards.map(t=>`<button class="ticket" data-do="task:${t.id}"><span class="row small"><span>${t.id}</span><span class="tile-machine">${icon(machines[owner(t)].icon,14)}${machines[owner(t)].name}</span></span><strong>${esc(t.title)}</strong><span class="small">${esc(t.ask?'Подтвердить навык':t.steps[t.step]||'Проверки завершены')}</span><span class="row team">${people(t).map(a=>mark(a,19)).join('')}<small>${t.step} из ${t.steps.length}</small></span></button>`).join('')||'<div class="empty-board">Нет задач</div>'}</section>`}).join('')}</div></section>`
}
function render(scroll=false){
 const t=task(), old=$('.conversation')?.scrollTop||0;
 const ws=$('#workspace');
 ws.className=(folded?'folded ':'')+(hideRight?'hideRight ':'')+(mobilePanel?'overlay ':'');
 ws.innerHTML=side()+`<main>${topbar()}${view==='board'?board():`<div class="work"><section class="chat" aria-label="Диалог"><div class="conversation">${t?messages(t):blank()}</div>${composer(t)}</section>${t?inspector(t):''}</div>`}</main>`+(mobilePanel?'<button class="veil" aria-label="Закрыть панель" data-do="dismiss"></button>':'');
 const box=$('.conversation');
 if(box){resize();box.scrollTop=scroll?box.scrollHeight:old}
 save()
}
function resize(){const txt=$('#input');if(txt){txt.style.height='auto';txt.style.height=Math.min(146,txt.scrollHeight)+'px'}}

