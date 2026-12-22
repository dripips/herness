function showArchitecture(i=0){
 const data=architecture[i];
 const ref=[['app-server','Codex App Server'],['agent-configuration/agents-md','Инструкции AGENTS.md'],['agent-configuration/subagents','Делегирование в Codex'],['pricing','Лимиты подписки']][i];
 popup('Как устроено',`<div class="tabs seg">${architecture.map((a,j)=>`<button aria-pressed="${i===j}" data-do="about:${j}">${a.title}</button>`).join('')}</div>
 ${paragraph(data.intro)}${data.items.map(([n,v])=>pair(n,v)).join('')}
 <a class="doc" href="https://learn.chatgpt.com/docs/${ref[0]}" target="_blank" rel="noopener noreferrer">${ref[1]} ${icon('arrow-up-right',14)}</a>`,true)
}
function showAgents(which){
 const t=task(), ids=['lead',...t.people];
 const explain={astra:'Риск двойного списания оправдывает отдельный разбор одновременных запросов.',sol:'Нужен один ответственный за правки в обработчике платежей.',luna:'Есть короткий повторяемый сценарий с известным ожидаемым результатом.',lead:models.lead.action};
 popup('Команда задачи',`<div class="agent-list">${ids.map(id=>{
 const m=models[id]; return `<button data-do="agent:${id}" aria-pressed="${which===id}">${mark(id,20)}${m.name}</button>`
 }).join('')}</div>
 ${ids.filter(id=>!which||which===id).map(id=>{
 const m=models[id];return pair(mark(id,20)+' '+m.model+' · '+m.effort,`<b>${m.role}.</b> ${t.id==='BS-142'?explain[id]:m.action}`)
 }).join('')}
 ${paragraph('В макете показаны роли. Команда не работает в фоне, модели не запущены.')}
 ${option('mode','Выбор моделей для новых задач',modes[db.mode],'sliders-horizontal')}`,true)
}
function showSkills(used){
 const keys=used?task().use:Object.keys(skills).filter(k=>k!=='visual'||project().added);
 popup(used?'Навыки задачи':'Навыки',paragraph(used?'Подобраны автоматически для '+task().id+'.':'Проверенные навыки выбираются автоматически. Для новых установок нужно твоё разрешение.')+(!used&&pending()?option('approval','Запрос на установку','Сравнение скриншотов · '+pending().id,'download'):'')+keys.map(k=>pair(icon('blocks')+' '+skills[k][0],skills[k][2]+'<br><code>'+skills[k][1]+'</code>')).join('')+(used?option('skills','Все навыки','','layers'):''))
}
function showMemory(used){
 const p=project(),memo=p.memo.filter((m,i)=>!used||task().mem.includes(i));
 popup(used?'Память задачи':'Память проекта',paragraph(`${esc(p.name)} · ${used?'Заметки, выбранные для '+task().id+'. Правила AGENTS.md действуют всегда.':'Здесь собраны правила и решения только этого проекта.'}`)+
 (memo.map(m=>pair(esc(m[0]),esc(m[1])+'<br><code>'+esc(m[2])+'</code>')).join('')||paragraph('Пока нет отдельных заметок.'))+
 (used?option('memory','Вся память проекта','','brain'):option('remember','Добавить решение','Сохранить в этом браузере','plus')))
}
function pickTask(why){
 const selecting=why==='switch', ask=why==='ambiguity', searching=why==='search';
 let list=searching?db.projects:[project()];
 popup(ask?'Какую задачу продолжить?':selecting?'Контекст сообщения':'Поиск по задачам',
 (ask?paragraph('Нашёл несколько подходящих задач. Сообщение будет добавлено только в выбранную сессию.'):'')+
 (searching?'<input id="query" type="search" aria-label="Номер или название" placeholder="Номер, проект или название">':'')+
 (selecting?option('route:new','Начать новую задачу','Чистая сессия с правилами проекта','plus'):'')+
 '<div id="results">'+list.flatMap(p=>p.tasks.filter(t=>!ask||t.state!=='done').map(t=>
 option((ask?'answer:':selecting?'route:':'task:')+t.id,esc(t.title),esc(p.name)+' · '+t.id+' · '+stages[t.state],null,stateMark(t.state)))).join('')+'</div><p id="none" hidden>Ничего не найдено</p>');
}
function showPanel(cmd,id){
 const t=task(),p=project();
 switch(cmd){
 case 'search':case 'switch':case 'ambiguity':pickTask(cmd);break;
 case 'about':showArchitecture(+id||0);break;
 case 'settings':popup('Настройки макета',paragraph('Данные примеров, решения и сообщения сохраняются локально в этом браузере, если хранилище доступно. Реальный аккаунт не подключён. Не вводи секреты.')+option('devices','Устройства и доступ','MacBook и Windows PC','monitor-smartphone')+option('mode','Выбор моделей',modes[db.mode],'sliders-horizontal')+option('limits','Лимиты подписки','Демонстрационные данные','gauge')+option('reset','Сбросить макет','Вернуть исходные примеры','rotate-ccw'));break;
 case 'reset':popup('Сбросить макет?',paragraph('Все добавленные в макете задачи, проекты и заметки будут удалены из этого браузера.')+actions('resetYes','Сбросить','settings','Отмена'));break;
 case 'agent':case 'agents':showAgents(id);break;
 case 'memory':case 'memoryUsed':showMemory(cmd==='memoryUsed');break;
 case 'remember':popup('Добавить решение',paragraph('Только для проекта '+esc(p.name)+'. Новые задачи будут искать совпадения по словам.')+'<textarea id="memo" rows="4" placeholder="Например, все примеры для оплаты проверяем локально" aria-label="Решение" maxlength="500"></textarea>'+actions('saveMemo','Сохранить','memory','Отмена'));break;
 case 'skills':case 'skillsUsed':showSkills(cmd==='skillsUsed');break;
 case 'approval':popup('Запрос на установку',paragraph('Пример запроса от Terra для '+pending().id+'. Файлы не будут загружены или установлены.')+pair('Сравнение скриншотов','Сравнить два скриншота каталога и отметить различия.')+pair('Источник и версия','Демо-каталог Herness · visual-diff 1.0.0 · только для DEMO SHOP')+pair('Доступ','Чтение локальных скриншотов и запись отчёта в папку задачи. Без доступа к сети.')+paragraph('Если пропустить, Terra проверит экраны в браузере.')+actions('approve','Разрешить в демо','decline','Без установки'));break;
 case 'log':popup('Журнал · '+t.id,paragraph('События макета · '+stages[t.state])+deviceLog(t)+pair('Выбрана сессия '+t.id,esc(p.name)+' · '+(t.mode?modes[t.mode]:'Авто'))+pair('Собран контекст',`Заметок — ${t.mem.length}. Навыков — ${t.use.length}. `+people(t).map(k=>models[k].name).join(', ')+'.')+t.steps.map((s,i)=>pair(esc(s),i<t.step?'Выполнено':i===t.step?stages[t.state]:'В очереди')).join('')+(t.choice?pair('Решение по навыку',t.choice):'')+(t.state==='done'?pair('Результат',esc(t.finish)):'')+option('limits','Расход по задаче',t.tokens+' токенов','activity'));break;
 case 'file':{
 const [name,add,sub,snippet]=t.files[id];
 popup(name,paragraph('Фрагмент примера · +'+add+' −'+sub+' во всём файле')+'<pre>'+snippet.split('\n').map(l=>`<span class="${l[0]==='+'?'plus':'minus'}">${esc(l)}</span>`).join('')+'</pre>'+paragraph('Иллюстрация для макета. Репозиторий не открывался.'),true);break}
 case 'limits':popup('Лимит подписки',paragraph('Демонстрационные значения. Реальное приложение сможет получать остаток через Codex App Server.')+pair('Осталось 68% на неделю','Использовано 32%. Следующее обновление через 3 дня.')+(t?pair(t.id+' · '+t.tokens+' токенов','Пример суммарного расхода задачи и агентов. Токены нельзя точно перевести в процент общей подписки.'):'')+option('mode','Режим работы',modes[db.mode],'gauge')+option('about:3','Как проверить экономию','','activity'));break;
 case 'projects':popup('Проекты',db.projects.map(r=>option('project:'+r.pid,esc(r.name),'Задач — '+r.tasks.length,r.icon)).join('')+option('project','Добавить проект','','plus'));break;
 case 'project':popup('Добавить проект',paragraph('У проекта будут отдельные задачи и память. Для макета достаточно названия.')+'<input id="project-name" placeholder="Мой проект" aria-label="Название проекта" maxlength="40">'+actions('saveProject','Создать','close','Отмена'));break;
 case 'mode':popup('Выбор моделей',paragraph('Для новых задач во всех проектах. Текущие сессии сохранят свои модели.')+Object.keys(modes).map((m,i)=>option('choose:'+m,modes[m],['Sol ведёт обычные задачи, Astra разбирает сложные ошибки, Terra проверяет интерфейс, Luna берёт короткие проверки.','Один исполнитель, без параллельной проверки. Для простых задач — Luna.','Astra анализирует проблему, Sol вносит изменения и проверяет результат.'][i],['wand-sparkles','leaf','workflow'][i],db.mode===m?icon('check'):'')).join(''));break;
 case 'more':popup(t.id+' · '+stages[t.state],(t.ask?option('approval','Решить по навыку','','blocks'):t.state!=='done'?option('pause',t.state==='paused'?'Продолжить':'Приостановить','',t.state==='paused'?'play':'pause')+option('finish','Показать результат','Завершить демосценарий','check'):'')+option('devices','Устройства и доступ',machines[owner(t)].name,'monitor-smartphone')+option('agents','Команда задачи','','workflow')+option('log','Журнал действий','','terminal')+option('rename','Изменить название','','square-pen'));break;
 case 'rename':popup('Название задачи','<input id="title" value="'+esc(t.title)+'" maxlength="90" aria-label="Новое название">'+actions('saveTitle','Сохранить','close','Отмена'));break;
 }
}

