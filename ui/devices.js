const machines = {
 mac: {name:'MacBook', platform:'macOS', icon:'laptop'},
 win: {name:'Windows PC', platform:'Windows', icon:'monitor'}
};
const permissions={
 read:{name:'Только чтение',short:'Чтение',icon:'shield-lock',description:'Изучать файлы и готовить план. Для записи и запуска проверок с изменениями нужно сменить режим.'},
 project:{name:'Рабочая папка',short:'Рабочая папка',icon:'shield-check',description:'Менять файлы проекта и работать во временных папках. Выход за ограничения требует подтверждения.'},
 full:{name:'Полный доступ',short:'Полный доступ',icon:'shield-alert',description:'Команды без изоляции Codex и запросов на подтверждение. Возможны изменения за пределами проекта и доступ к сети.'}
};
const owner=t=>t?(t.machine||'mac'):(project().nextMachine||'mac');
const other=t=>owner(t)==='mac'?'win':'mac';
const connected=k=>k==='mac'||!db.pcOffline;
const folder=k=>(k==='mac'?'~/Projects/':'D:\\Projects\\')+esc(project().name);
const scope=t=>t?.id||db.pid;
const elevated=new Set();
const rights=t=>elevated.has(scope(t))?'full':(t?.rights||(!t&&project().nextRights)||'project');
function addEvent(t,title,text){
 if(t)(t.events??=[]).push({title,text,time:now()})
}
function deviceLog(t){
 return pair(icon(machines[owner(t)].icon)+' '+machines[owner(t)].name,permissions[rights(t)].name+' · '+folder(owner(t)))+
 (t.events||[]).map(event=>pair(esc(event.title)+' · '+esc(event.time),esc(event.text))).join('')
}
function accessButton(t){
 const access=rights(t),mode=permissions[access];
 return `<button data-do="access" class="mode access ${access}" aria-label="Доступ · ${mode.name}" title="Изменить доступ">${icon(mode.icon,15)}<span>${mode.short}</span>${icon('chevron-down',13)}</button>`
}
function deviceButton(t){
 const id=owner(t),d=machines[id];
 return `<button data-do="devices" class="machine" aria-label="Устройства · ${d.name}" title="Выбор устройства и удалённая проверка">${icon(d.icon,16)}<span>${d.name}</span><i class="light ${connected(id)?'':'off'}"></i>${icon('chevron-down',13)}</button>`
}
function accessPanel(){
 const t=task(),k=owner(t),mode=rights(t);
 popup('Доступ агента',`<div class="scope">${icon(machines[k].icon,19)}<span><b>${machines[k].name} · ${t?.id||'Следующая задача'}</b><small>${folder(k)}</small></span></div>
 ${Object.entries(permissions).map(([v,r])=>`<button data-do="permit:${v}" class="option access-choice ${v}" aria-pressed="${v===mode}">${icon(r.icon,20)}<span>${r.name}<small>${r.description}</small></span>${icon(v===mode?'circle-check':'circle',17)}</button>`).join('')}
 ${paragraph('Демо. Настройки компьютера и Codex не меняются. Установка новых навыков всегда согласуется отдельно.')}`)
}
function confirmFull(){
 const t=task(),k=owner(t);
 popup('Включить полный доступ?',`<div class="warn">${icon('shield-alert',22)}<b>${machines[k].name} · ${t?.id||'Следующая задача'}</b></div>
 ${pair('Границы доступа','Агент сможет запускать команды, читать, изменять и удалять файлы вне рабочей папки с правами текущего пользователя, а также обращаться к сети без согласования с Codex.')}
 ${pair('Только для этой задачи','Разрешение прекратится при завершении задачи, смене компьютера или перезагрузке окна. Новые навыки согласуются отдельно.')}
 ${paragraph('В макете изменится только обозначение режима. Системные права останутся прежними.')}
 ${actions('grant','Включить в демо','access','Отмена')}`)
}
function setPermission(mode){
 const t=task(),k=owner(t);
 if(!connected(k)&&mode==='full')return offlinePanel();
 if(mode==='full')elevated.add(scope(t));
 else{
 elevated.delete(scope(t));
 if(t)t.rights=mode;else project().nextRights=mode
 }
 addEvent(t,'Режим доступа',machines[k].name+' · '+permissions[mode].name);
 dismiss();render();notice(permissions[mode].name+' · '+machines[k].name)
}
function attachPermissions(t){
 t.machine=owner(null);
 t.rights=project().nextRights||'project';
 delete project().nextMachine;
 delete project().nextRights;
 if(elevated.delete(db.pid))elevated.add(t.id);
 addEvent(t,'Старт задачи',machines[t.machine].name+' · '+permissions[rights(t)].name)
}
function accessNotice(t){
 if(!connected(owner(t)))return `<button class="warning-bar" data-do="devices">${icon('wifi-off',15)}Windows PC не в сети · Открыть устройства</button>`;
 if(rights(t)==='full')return `<button class="warning-bar" data-do="permit:project">${icon('shield-alert',15)} Полный доступ · ${machines[owner(t)].name}<b>Ограничить</b></button>`;
 if(rights(t)==='read')return `<button class="read-bar" data-do="access">${icon('shield-lock',15)}Только анализ · Изменение файлов приостановлено</button>`;
 return ''
}
function offlinePanel(){
 popup('Windows PC не в сети',paragraph('Запуск не подтверждён. Задача и файлы остаются на прежнем устройстве. После подключения повтори действие вручную.')+option('connect','Подключить в демо','Показать Windows PC в сети','wifi'))
}
function availableForWrite(t){
 if(!connected(owner(t))){offlinePanel();return false}
 if(rights(t)!=='read')return true;
 popup('Нужна запись в проект',paragraph('В режиме чтения можно анализировать код. Для этой операции нужен доступ к рабочей папке. Текущий режим сохранён.')+option('access','Изменить доступ','Затем повтори действие','shield-check'));return false
}

function devicePanel(){
 const t=task(),k=owner(t),d=other(t),isBoard=view==='board';
 const rows=Object.entries(machines).map(([id,m])=>`<div class="computer ${k===id&&!isBoard?'current':''}"><span class="hardware">${icon(m.icon,22)}</span><div><b>${m.name}</b><small><i class="light ${connected(id)?'':'off'}"></i>${connected(id)?'В сети':'Не в сети'} · ${m.platform}</small></div>
 ${!isBoard&&id===k?'<span class="selected-device">'+(t?t.id:'Следующая')+'</span>':''}
 ${id==='win'?ib('connect',connected('win')?'wifi':'wifi-off',connected('win')?'Отключить Windows PC в демо':'Подключить Windows PC в демо'):''}</div>`).join('');
 const choices=t&&!isBoard?
 option('transfer','Передать задачу','Продолжить на '+machines[d].name+' с текущего шага','arrow-left-right')+
 option('remote','Запустить тесты на '+machines[d].name,'Оставить основную задачу на '+machines[k].name,'monitor-play')+
 option('access','Доступ на '+machines[k].name,permissions[rights(t)].name,'shield-check'):
 isBoard?paragraph('Открой задачу в чате, чтобы передать её или запустить проверки на втором устройстве.'):
 option('setMachine','Начать на '+machines[d].name,'Для следующей задачи · полный доступ сбросится','arrow-left-right')+
 option('access','Доступ на '+machines[k].name,permissions[rights(t)].name,'shield-check');
 popup('Устройства',`<div class="device-list">${rows}</div>${choices}
 ${option('sync','Синхронизация проекта',esc(project().name)+' · '+(db.pcOffline?'Ожидание сети':'Демонстрационные данные'),'cloud-sync')}
 <p class="footnote">Макет · Значок Wi-Fi меняет доступность ПК в примере.</p>`)
}
function syncPanel(){
 const t=task(),p=project();
 popup('Синхронизация проекта',paragraph('Демо · '+esc(p.name)+' · '+(db.pcOffline?'Windows PC отключён. Новые данные остаются локально.':'Оба устройства в сети. Обмен показан на примере.'))+
 pair('Общие данные',`Задач — ${p.tasks.length}. Записей памяти — ${p.memo.length}. Сохраняются решения, следующие шаги и список нужных навыков.`)+
 pair('Изменения кода','При передаче сверяем ветку и версию проекта. Несохранённые изменения нужно сохранить на исходном компьютере до переключения.')+
 pair('Остаются на устройстве','Вход в ChatGPT, пароли, локальные настройки и разрешения на полный доступ. Недостающие навыки требуют подтверждения.')+
 option('devices','Устройства',null,'monitor-smartphone'))
}
function reviewMove(test){
 const t=task(),k=owner(t),d=other(t);
 if(!connected(k)||!connected(d))return offlinePanel();
 if(test&&!availableForWrite(t))return;
 const destMode=!test&&rights(t)==='read'?'read':'project';
 popup(test?'Удалённая проверка':'Передача задачи',`<div class="handoff">
 ${icon(machines[k].icon,23)}${machines[k].name}${icon('arrow-right',19)}${icon(machines[d].icon,23)}${machines[d].name}</div>
 ${pair(t.id+' · '+esc(t.title),test?'Основная задача останется на '+machines[k].name+'. Тесты выполнятся на отдельной копии.':'На исходном устройстве работа остановится. Статус, план и история сохранятся.')}
 ${pair(icon('git-branch')+' task/'+t.id.toLowerCase(),`Версия ${revision(t)} · Изменения сохранены в демоснимке. ${test?'':('Следующий шаг — '+esc(t.steps[t.step]||'проверить результат')+'.')}`)}
 ${pair(icon(permissions[destMode].icon)+' '+permissions[destMode].name,folder(d)+(test?' · отдельная копия':'')+'<br>Полный доступ не передаётся.')}
 ${paragraph('Демонстрация. Файлы и команды не отправляются.')}
 ${actions(test?'startTest':'move',test?'Запустить тесты':'Передать задачу','devices','Отмена')}`)
}
const revision=t=>'v'+(t.revision||1);
function moveTask(){
 const t=task(),k=owner(t),d=other(t);
 if(!connected(k)||!connected(d))return offlinePanel();
 t.rights=rights(t)==='read'?'read':'project';elevated.delete(t.id);
 t.machine=d;
 addEvent(t,'Задача передана',machines[k].name+' → '+machines[d].name+' · '+revision(t)+' · '+permissions[rights(t)].name);
 dismiss();render();notice(t.id+' · Теперь на '+machines[d].name)
}
function testReport(t){
 const c=t.report;if(!c)return '';
 const fresh=c.revision===revision(t);
 return `<button data-do="testResult" class="report">${icon(fresh?'monitor-check':'history',18)}<span>${machines[c.host].name} · ${fresh?'Тесты прошли':'Результат устарел'}<small>Демо · ${c.revision} · ${c.time}</small></span>${icon('chevron-right',15)}</button>`
}
function runTest(){
 const t=task(),dest=other(t);
 if(!availableForWrite(t))return;
 if(!connected(dest))return offlinePanel();
 t.report={host:dest,revision:revision(t),time:now()};
 addEvent(t,'Удалённая проверка',machines[dest].name+' · '+revision(t)+' · тесты прошли в демо');
 dismiss();render(true);showTest()
}
function showTest(){
 const t=task(),c=t.report,fresh=c.revision===revision(t);
 popup('Результат проверки',pair(icon('monitor-check')+' '+machines[c.host].name+' · '+c.revision,fresh?'Демо · Все проверки прошли. Код на основном устройстве не изменился.':'Код изменился. Для текущей версии нужна повторная проверка.')+
 pair('Основная задача',t.id+' · '+machines[owner(t)].name+' · '+revision(t))+
 option('log','Журнал действий','История запусков и разрешений','terminal')+
 option('devices','Устройства',null,'monitor-smartphone'))
}
function deviceCommand(cmd,id){
 switch(cmd){
 case 'setMachine':{
 const target=other(null);
 if(!connected(target)){offlinePanel();break}
 elevated.delete(db.pid);project().nextMachine=target;
 dismiss();render();notice('Следующая задача · '+machines[target].name);break}
 case 'devices':devicePanel();break;
 case 'sync':syncPanel();break;
 case 'transfer':case 'remote':reviewMove(cmd==='remote');break;
 case 'startTest':runTest();break;
 case 'testResult':showTest();break;
 case 'move':moveTask();break;
 case 'access':accessPanel();break;
 case 'permit':if(id==='full')confirmFull();else setPermission(id);break;
 case 'grant':setPermission('full');break;
 case 'connect':
 db.pcOffline=!db.pcOffline;
 if(db.pcOffline){
 for(const p of db.projects)if(p.nextMachine==='win')elevated.delete(p.pid);
 for(const p of db.projects)for(const t of p.tasks){
 if(owner(t)==='win')elevated.delete(t.id)
 }}
 render();devicePanel();break;
 default:return false;
 }
 return true
}
