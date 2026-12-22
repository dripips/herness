function dismiss(){modal.close();mobilePanel=''}
function goto(id){
 const p=db.projects.find(r=>r.tasks.some(t=>t.id===id));
 if(p)db.pid=p.pid;
 project().sel=p?id:null;
 view='chat';collapsed=false;dismiss();render();
 $('.conversation').scrollTop=0;
 if(!p)$('#input').focus()
}
const words=s=>s.toLowerCase().split(/[^a-zа-яё0-9]+/i).filter(w=>w.length>=4).map(w=>w.slice(0,4))
const match=(str,txt)=>words(str).some(w=>words(txt).includes(w))
function route(text){
 const hard=/плат[её]ж|оплат|списан|архитектур|миграци|сложн|взаимодейств/i.test(text);
 const visual=/экран|форм[ауые]|мобил|телефон|интерфейс|дизайн|браузер|кнопк|вёрстк|верстк|ui\b/i.test(text);
 const small=/опечатк|текст|пример|документ|переимен|список|логи/i.test(text);
 const deep=db.mode==='deep'||hard&&db.mode!=='eco';
 const people=deep?['astra','sol']:visual&&db.mode==='auto'?['sol','terra']:small&&!hard&&!visual&&db.mode!=='eco'?['luna']:[];
 const use=visual?['ui','browser']:small&&!hard?['review']:['debug','tdd'];
 if(visual&&project().added)use.push('visual');
 const mem=project().memo.flatMap((m,i)=>match(m[1],text)?[i]:[]);
 const n=1+Math.max(0,...tasks().map(t=>Number(t.id.split('-').pop())));
 const id=db.pid+'-'+String(n).padStart(2,'0');
 return {id,title:text.length>52?text.slice(0,51)+'…':text,state:'active',people,use,mem,mode:db.mode,time:now(),prompt:text,
 reply:'Открыл отдельную сессию '+id+'. '+(deep?'Astra проанализирует риски, Sol займётся реализацией.':people.length>1?'Sol внесёт изменения, Terra проверит результат на разных экранах.':people[0]==='luna'?'Задача небольшая, её выполнит Luna.':'С задачей справится Sol. Дополнительных агентов не подключаю.'),
 steps:[deep?'Разобрать риски и зависимости':'Собрать контекст',visual?'Проверить интерфейс на двух экранах':'Внести правку и проверить результат'],step:0,
 finish:'Демосценарий завершён. В рабочей версии здесь будут изменения и результаты проверок. Файлы не изменены.',tokens:'0'}
}
function send(force){
 const text=(draft[draftId()]||'').trim();if(!text){$('#input')?.focus();notice('Введи сообщение');return}
 let t=task();
 const active=tasks().filter(j=>j.state!=='done');
 const id=text.toUpperCase().match(/\b[A-Z][A-Z0-9]*-\d+\b/g)?.find(code=>db.projects.some(r=>code.startsWith(r.pid+'-')));
 if(force)t=tasks().find(j=>j.id===force);
 else if(/^(новая задача|создай задачу)/i.test(text))t=null;
 else if(id){
 t=tasks().find(j=>j.id===id);
 if(!t){notice('В этом проекте нет задачи '+id);return}
 }else if(/^(продолж|вернись|верн[её]мся|додел)/i.test(text)){
 const matches=tasks().filter(j=>match(j.title,text));
 if(matches.length===1)t=matches[0];
 else if(active.length>1){showPanel('ambiguity');return}
 else t=active[0]||t
 }else if(t&&/^(исправь|добавь|нужн[оа]|проверь|поменяй|обнови|найди|сделай|реализуй|подготовь|создай|разберись|напиши)/i.test(text)&&
 !/(ещ[её]|тоже|это|этот|эту|здесь|там|тест|заодно|также)/i.test(text)){
 const subject=text.replace(/^\S+\s*/, '');
 const related=tasks().filter(j=>match(j.title,subject));
 if(!related.includes(t)&&!match(t.prompt,subject)){
 popup('К какой задаче отнести запрос?',paragraph('Похоже, тема сменилась. Выбери, какой контекст использовать.')+
 option('answer:new','Создать задачу','Только правила и подходящие заметки проекта','plus')+
 [...related.filter(j=>j!==t).slice(0,2),t].map(j=>option('answer:'+j.id,esc(j.title),j.id+(t===j?' · Текущая задача':''),'message-square')).join(''));return
 }
 }
 if(!connected(owner(t)))return offlinePanel();
 delete draft[draftId()];
 if(!t){
 const next=route(text);attachPermissions(next);
 if(rights(next)==='read'){
 next.analysisOnly=true;
 next.reply='Открыл '+next.id+' в режиме чтения. Подготовлю план проверки без изменений в проекте.';
 next.steps=['Изучить контекст','Подготовить план'];
 next.finish='План анализа подготовлен. Файлы не изменены.';
 }
 tasks().unshift(next);goto(next.id);return
 }
 let reply='Уточнение сохранено в '+t.id+'. В деморежиме код и тесты не запускаются.';
 if(rights(t)==='read')reply='Запрос записан. Доступен только анализ, изменения в файлы не вносятся.';
 else if(t.state==='waiting')reply='Уточнение сохранено. Выбери, использовать ли новый навык, чтобы продолжить.';
 else if(/(на паузу|приостанов|останови)/i.test(text)&&t.state==='active'){t.state='paused';reply='Задача на паузе. Следующий шаг сохранён.'}
 else if(/(статус|что осталось|как дела|что сделано)/i.test(text)){reply=stages[t.state]+'. '+(t.steps[t.step]||t.finish)}
 else if(t.state!=='active'){if(t.state==='done'){t.steps.push('Проверить уточнение');t.finish='Уточнение обработано в демосценарии. Репозиторий не изменён.'}t.state='active';reply='Продолжаю '+t.id+'. Следующий шаг — '+t.steps[t.step].toLowerCase()+'.'}
 if(rights(t)!=='read'&&t.state==='active'&&/^(исправь|добавь|обнови|поменяй|внеси)/i.test(text))t.revision=(t.revision||1)+1;
 ;(t.notes??=[]).push([text,reply,now()]);project().sel=t.id;dismiss();render(true)
}
function change(cmd,id,button){
 if(deviceCommand(cmd,id))return;
 const p=project(),t=task();
 switch(cmd){
 case 'close':modal.close();return;
 case 'dismiss':mobilePanel='';break;
 case 'left':if(innerWidth<=900)mobilePanel=mobilePanel==='left'?'':'left';else folded=!folded;break;
 case 'right':if(innerWidth<=1100)mobilePanel=mobilePanel==='right'?'':'right';else hideRight=!hideRight;break;
 case 'chat':case 'board':view=cmd;break;
 case 'new':goto(null);return;
 case 'task':goto(id);return;
 case 'route':{
 const from=draftId(),to=id==='new'?db.pid:id;
 if(from!==to&&draft[from]){
 if(draft[to]){notice('У обеих задач есть черновики. Каждый оставлен в своей задаче.')}
 else{draft[to]=draft[from];delete draft[from]}
 }
 goto(id);$('#input').focus();return}
 case 'project':if(!id){showPanel(cmd);return}
 if(db.pid===id&&!modal.open){collapsed=!collapsed;render();return}
 db.pid=id;collapsed=false;goto(project().sel);return;
 case 'saveProject':{
 const name=$('#project-name').value.trim();if(!name){notice('Нужно название проекта');return}
 if(db.projects.some(r=>r.name.toLowerCase()===name.toLowerCase())){notice('Этот проект уже есть');return}
 db.pid='P'+(db.projects.length+1);db.projects.push({name,pid:db.pid,icon:'folder',tasks:[],memo:[],sel:null});goto(null);return}
 case 'saveTitle':if(!$('#title').value.trim()){notice('Укажи название');return}t.title=$('#title').value.trim();break;
 case 'saveMemo':{
 const text=$('#memo').value.trim();if(!text){notice('Введи решение');return}
 p.memo.push(['Решение '+(p.memo.length+1),text,'Автор · '+now()]);save();showMemory(false);return}
 case 'suggest':$('#input').value=draft[draftId()]=button.innerText;resize();$('#input').focus();return;
 case 'send':send();return;
 case 'answer':send(id);return;
 case 'choose':db.mode=id;notice('Режим новых задач — '+modes[id]);break;
 case 'pause':if(t.state==='paused'&&!connected(owner(t)))return offlinePanel();if(t.state==='paused'&&!t.analysisOnly&&!availableForWrite(t))return; t.state=t.state==='paused'?'active':'paused';notice(stages[t.state]);break;
 case 'finish':if(!connected(owner(t)))return offlinePanel();if(!t.analysisOnly&&!availableForWrite(t))return; elevated.delete(t.id);t.step=t.steps.length;t.state='done';dismiss();render(true);notice('Демосценарий завершён');return;
 case 'approve':case 'decline':{
 const a=pending();if(!connected(owner(a)))return offlinePanel();if(cmd==='approve'&&rights(a)==='read'){goto(a.id);availableForWrite(a);return} a.ask=false;a.state='active';
 if(cmd==='approve'){p.added=true;a.use.push('visual');a.choice='Подтверждено в макете. Ничего не установлено.'}
 else a.choice='Продолжаем без нового навыка.';
 a.reply=a.choice+' Terra проверит фильтры на двух экранах.';goto(a.id);notice(a.choice);return}
 case 'resetYes':elevated.clear();db=sample();draft={};folded=hideRight=false;goto(project().sel);notice('Макет восстановлен');return;
 default:showPanel(cmd,id);return
 }
 if(cmd!=='left'&&cmd!=='right')dismiss();render()
}
document.addEventListener('click',e=>{
 const button=e.target.closest('button[data-do]');
 if(button){const [cmd,id]=button.dataset.do.split(':');change(cmd,id,button)}
 else if(e.target===modal){const r=modal.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)modal.close()}
});
document.addEventListener('input',e=>{
 if(e.target.id==='input'){draft[draftId()]=e.target.value;resize()}
 if(e.target.id==='query'){
 const q=e.target.value.toLowerCase().trim();
 document.querySelectorAll('#results button').forEach(b=>b.hidden=!b.textContent.toLowerCase().includes(q));
 const exact=Array.from(document.querySelectorAll('#results button')).find(b=>b.dataset.do.toLowerCase()==='task:'+q);
 if(exact)$('#results').prepend(exact);
 $('#none').hidden=!!$('#results button:not([hidden])')
 }
});
document.addEventListener('keydown',e=>{
 if(e.isComposing)return;
 if(modal.open){
 if(e.key==='Enter'&&e.target.matches('input')){e.preventDefault();(modal.querySelector('.primary')||modal.querySelector('#results button:not([hidden])'))?.click()}
 return}
 if(e.key==='Escape'&&mobilePanel)change('dismiss');
 if(e.code==='KeyK'&&(e.ctrlKey||e.metaKey)){e.preventDefault();showPanel('search')}
 if(e.code==='KeyN'&&e.altKey){e.preventDefault();goto(null)}
 if(e.target.id==='input'&&e.key==='Enter'&&!e.shiftKey){e.preventDefault();send()}
});
window.addEventListener('resize',()=>{if(mobilePanel&&innerWidth>(mobilePanel==='left'?900:1100)){mobilePanel='';render()}resize()});
render();

