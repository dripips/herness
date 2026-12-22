function dismiss(){modal.close();panel=''}
async function changeView(next='chat',scroll=false){
 dismiss();view=next;render(scroll);await persist()
}
async function openFolder(){
 dismiss()
 const root=await invoke('choose_folder')
 if(!root)return
 let p=db.projects.find(r=>r.cwd===root.cwd)
 if(!p){
  let code=root.name.toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,4)||'PR'
  if(code==='BOXS')code='BS'
  while(db.projects.some(r=>r.code===code))code+='X'
  p={...root,id:crypto.randomUUID?.()||Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),code,counter:0,tasks:[],memo:[],sel:null,pinned:[]}
  db.projects.push(p)
 }
 db.pid=p.id;db.mode=p.mode||'auto';collapsed=false
 await changeView('chat',true);getSkills(p);$('#input')?.focus()
}
async function importPortable(data){
 const p=project()
 const t=newTask(p,data.title,{...data,access:'read',state:'paused'})
 record(t,'Перенос · только чтение')
 await changeView('chat',true)
}
function accountDialog(){
 const l=account.limits
 popup('Подключение',`<div id="account-body">${pair(icon('terminal')+' '+connection(),account.auth==='chatgpt'?'Используется вход в локальный Codex через ChatGPT.':esc(account.error||'Выполни codex login в терминале и войди через ChatGPT.'))}
 ${quotaWindows()}${limitStamp()?paragraph(esc(limitStamp())):''}
 ${l?pair('Доступно '+teamRemaining(account)+'%',(l.secondaryUsedPercent==null?'Остаток по данным Codex. ':'Основной лимит '+Math.max(0,100-l.usedPercent)+'% · дополнительный '+Math.max(0,100-l.secondaryUsedPercent)+'%. ')+(l.resetsAt?'Сброс основного лимита '+new Date(l.resetsAt*1000).toLocaleString('ru-RU'):'')):''}
 ${account.models?.length?pair('Доступные модели',account.models.map(m=>esc(modelTitle(m))).join(' · ')):''}
 ${task()?pair('Расход задачи',task().tokens||task().closedTokens||task().reviewTokens?number((task().tokens||0)+(task().closedTokens||0)+(task().reviewTokens||0))+' токенов по данным Codex. Расход подписки зависит и от модели.':'Нет данных о токенах.'):''}
 ${option('refresh',reporting?'Идёт проверка…':'Обновить подключение',null,'refresh-cw')}</div>`)
}
function accessDialog(){
 const p=project(),t=task()
 const details={read:'Анализ без разрешения на запись и без расширения прав команд.',project:'Работа в проекте и временных папках. Для выхода за границы потребуется отдельное подтверждение.',full:'Вне изоляции Codex. Агент сможет менять файлы вне проекта и обращаться к сети. Только на один запуск.'}
 popup('Доступ агента',`<div class="scope">${icon('laptop',19)}<span><b>${platform} · ${t?.id||'Следующая задача'}</b><small>${esc(p.cwd)}</small></span></div>
 ${Object.keys(details).map(v=>`<button data-do="permit:${v}" class="option access-choice ${v}" aria-pressed="${v===effective()}">${icon(v==='full'?'shield-alert':'shield-check',20)}<span>${accessLabels[v]}<small>${details[v]}</small></span>${icon(v===effective()?'circle-check':'circle',17)}</button>`).join('')}
 ${paragraph('Эти настройки управляют локальными командами Codex. Доступ подключённых сервисов и плагинов задаётся отдельно. При передаче задачи права не переносятся.')}`)
}
async function permit(mode){
 const p=project()
 let t=task()
 if(filesBusy())return notice('Подожди, пока файлы загрузятся.')
 if(t&&(live.has(t.id)||t.pending||hasFollowups(t))){notice('Сначала останови запуск или забери запрос из очереди');modal.close();return}
 if(mode===effective()){modal.close();return}
 if(mode==='full'){
  if(projectBusy(p)||queued(p).length)return notice('Дождись завершения очереди и подтверди полный доступ вручную.')
  dismiss()
  const key=activeId(),tid=t?.id||p.code+'-'+String(p.counter+1).padStart(3,'0')
  const ok=await invoke('access_grant',{id:tid,cwd:p.cwd,enable:true})
  if(!ok)return
  if(project()!==p||activeId()!==key||projectBusy(p)||t?.pending){await invoke('access_grant',{id:tid,cwd:p.cwd,enable:false});return}
  if(!t){
   t=newTask(p,'Новая задача',{access:p.nextAccess||'project'})
   drafts.set(t.id,drafts.get(key)||'');drafts.delete(key);moveFiles(key,t.id);delete p.nextAccess
  }
  full.add(t.id)
 }else if(t){
  if(full.has(t.id)){await invoke('access_grant',{id:t.id,cwd:p.cwd,enable:false});full.delete(t.id)}
  t.access=mode
 }else p.nextAccess=mode
 if(t)record(t,'Доступ · '+accessLabels[mode])
 await changeView()
}
function memoryDialog(){openMemory('notes')}
function editNote(index,from){
 const n=project().memo[index]||{title:from?task().title:'',text:from||'',pinned:false}
 if(index!=null)memView.detail={kind:'note',index,title:n.title}
 popup('Запись проекта',`<label class="portable-field">Название<input id="memo-title" maxlength="120" value="${esc(n.title.slice(0,120))}"></label>
 <label class="portable-field">Текст<textarea rows="6" id="memo-text" maxlength="1500">${esc(n.text.slice(0,1500))}</textarea></label>
 <label class="check"><input type="checkbox" id="pin" ${n.pinned?'checked':''}>Всегда учитывать для этого проекта</label>
 ${actions('storeNote:'+(index??''),'Сохранить','memory','Отмена')}${index!=null?staleControl(n.outdated)+option('deleteNote:'+index,'Удалить запись','','trash-2'):''}`)
}
function modeDialog(){
 const choice=autoSuggestion()
 popup('Режим оркестратора',(choice?'<div class="auto-explain"><small>Выбор «Авто» для текущего запроса</small>'+choice+'</div>':paragraph('Режим применяется к следующему запросу. Подбор модели происходит на компьютере.'))+
 Object.entries(modeLabels).map(([m,title],i)=>option('modeSet:'+m,title,[
 'Подбирает модель и глубину. Разделяет комплексные задачи на этапы при достаточном остатке лимита. Для рискованных правок подключает ревьюера.',
 'Один исполнитель с низким уровнем рассуждений. Без дополнительной проверки моделью.',
 'Исполнитель решает задачу, затем ревьюер проверяет результат в отдельной сессии на чтение. Использует больше лимита.',
 'План из нескольких этапов. Перед запуском можно изменить цели, модели, число запусков и резерв подписки.',
 'Одна модель и глубина на твой выбор. Текст напрямую в Codex без автоматического контекста и ревью.'
 ][i],['wand-sparkles','leaf','workflow','network','terminal'][i],db.mode===m?icon('check'):'')).join('')+option('terminal','Открыть Codex CLI в терминале','Отдельное окно и новая сессия в папке проекта.','square-terminal'))
}
function picker(search=false){
 const p=project()
 popup(search?'Поиск задач':'Куда отправить сообщение?',search?'<input id="query" type="search" aria-label="Поиск" placeholder="Номер, проект или название">':'')
 const list=(search?db.projects:[p]).flatMap(r=>r.tasks.map(t=>option((search?'task:':'targetSet:')+t.id,esc(t.title),esc(r.name)+' · '+t.id+' · '+displayLabel(t),null,cardState(displayState(t)))))
 modal.querySelector('.content').insertAdjacentHTML('beforeend',(!search?option('targetSet:new','Новая задача','Чистая сессия','plus'):'')+'<div id="results">'+list.join('')+'</div><p id="none" '+(list.length?'hidden':'')+'>Нет подходящих задач</p>')
}
function selectTask(id,move=false){
 const p=db.projects.find(p=>p.tasks.some(t=>t.id===id))||project()
 const before=activeId(),after=id==='new'?blankId(p):id
 if(move&&p.tasks.find(t=>t.id===id)?.pending)return notice('Сначала верни запрос из очереди в поле ввода.')
 if(move&&before!==after&&(filesBusy(before)||filesBusy(after)))return notice('Дождись загрузки файлов.')
 if(move&&before!==after&&(drafts.get(before)||draftFiles(before).length)){
  if(!drafts.get(after)&&!draftFiles(after).length){drafts.set(after,drafts.get(before)||'');drafts.delete(before);moveFiles(before,after)}
  else notice('У каждой задачи сохранён собственный черновик.')
 }
 p.sel=id==='new'?null:id;db.pid=p.id;collapsed=false
 inboxRead(id)
 getSkills(p);return changeView('chat',true)
}
const reviewDrafts=new Set()
async function submit(target,preview=false){
 const p=project(),key=activeId(),text=draftRequest(key),files=draftFiles(key)
 if(filesBusy(key))return notice('Дождись загрузки вложений.')
 if(!text){
  if(preview)notice('Сначала напиши запрос для подбора контекста.')
  return $('#input')?.focus()
 }
 const computer=computerChosen()
 if(computerRun())return notice('Сначала заверши управление компьютером.')
 preview||=computer||!!attachmentWarning(files)||db.mode==='team'||p.previewContext||reviewDrafts.has(key)||task()?.retryPreview&&!live.has(key)
 if(!preview&&!target&&!files.length){
  const picture=localPicture(task(),text)
  if(picture)return showPicture(task(),picture,text)
 }
 const confirm=preview?'confirmPreview:':'confirmSend:'
 if(account.auth!=='chatgpt'||!account.models?.length){accountDialog();return}
 const busy=overlappingProject(p)
 if(busy)return notice('Пересечение папок с проектом «'+busy.name+'». Дождись завершения его очереди.')
 let t=task()
 const code=text.toUpperCase().match(/^[A-Z0-9]+-\d+\b/)?.[0]
 if(target)t=p.tasks.find(r=>r.id===target)
 else if(/^новая задача|^создай задачу/i.test(text)&&t?.messages.length){
  return popup('Начать отдельную задачу?',paragraph('Создам чистую сессию. Режим — '+(t.access==='read'?'только чтение':'рабочая папка')+'. Полный доступ не переносится.')+actions(confirm+'new','Создать','close','Отмена'))
 }
 else if(code&&db.projects.some(r=>code.startsWith(r.code+'-'))){
  const found=p.tasks.find(j=>j.id===code)
  if(!found)return notice('Задачи '+code+' нет в этом проекте')
  if(found!==t)return popup('Отправить в '+code+'?',paragraph(esc(found.title)+' · '+accessLabels[effective(found)])+actions(confirm+code,'Продолжить','close','Отмена'))
 }else if(/^(продолж|вернись|верн[её]мся)/i.test(text)&&p.tasks.length>1&&!live.has(key)&&!hasFollowups(t)){
  const relevant=p.tasks.filter(j=>overlaps(j.title,text))
  if(relevant.length!==1||relevant[0]!==t){
   return popup('Какую задачу продолжить?',(relevant.length?relevant:p.tasks).map(j=>option(confirm+j.id,esc(j.title),j.id+' · '+accessLabels[effective(j)],'message-square')).join(''))
  }
 }
 if(t?.remote&&!t.remote.closed)return notice('Дождись завершения запроса с другого компьютера.')
 if(live.get(t?.id)?.cancelling)return notice('Дождись остановки текущего запуска.')
 if(t?.pending)return notice('Сначала верни запрос из очереди в поле ввода.')
 if(t&&t.id!==key&&(drafts.get(t.id)||draftFiles(t.id).length||filesBusy(t.id)))return notice('В '+t.id+' есть черновик. Открой задачу и проверь его перед отправкой.')
 const delayed=projectBusy(p)||queued(p).length>0
 if(delayed&&t&&effective(t)==='full')return notice('Полный доступ требует ручного запуска. Дождись завершения текущей задачи.')
 const isNew=!t
 if(isNew){
  const access=target==='new'&&task()?task().access:p.nextAccess
  t=prospectiveTask(p,text,{access:access||'project'})
 }
 if(computer&&(delayed||target&&target!==key||!isNew&&t!==task()))return notice('Выбери задачу и включи управление в её окне.')
 try{selectRoute(text,t,db.mode,files,computer)}catch(e){return notice(e.message)}
 const followup=!!(live.has(t.id)||hasFollowups(t))
 const submission={p,t,key,text,files,computer,isNew,access:effective(t),mode:db.mode,followup}
 if(preview)return openContext(submission)
 return commitSubmission(submission)
}
async function commitSubmission({p,t,key,text,isNew,access,mode,reviewOnly,files=[],computer=false,followup=false},prepared){
 const delayed=projectBusy(p)||queued(p).length>0
 const resume=prepared?.team?.resume
 if(computerRun()||!!prepared?.computer!==computer||computer&&(!computerChosen()||delayed||!prepared.fresh||reviewOnly||prepared.team||t.remote||t.portable||access!=='project'))
  throw Error('Условия управления изменились. Проверь доступ и открой запрос заново.')
 if(prepared?.team&&teamProblem(prepared.team,access))throw Error(teamProblem(prepared.team,access))
 const validTarget=isNew?prospectiveTask(p,text).id===t.id:p.tasks.includes(t)
 const validModel=m=>!m||account.models?.includes(m)
 if(followup&&(live.get(t.id)?.cancelling||!live.has(t.id)&&!hasFollowups(t)&&t.state!=='done'))
  throw Error('Запуск прерван. Проверь сообщение и отправь его заново.')
 if(project()!==p||key!==activeId()||!validTarget||t.pending||!followup&&live.has(t.id)||overlappingProject(p)||
  access!==effective(t)||delayed&&(access==='full'||reviewOnly||resume)||account.auth!=='chatgpt'||
  !validModel(prepared?.id)||!validModel(prepared?.reviewer)||
  (resume?t.messages[t.team?.origin]?.text!==text:reviewOnly?!t.needsReview:(draftRequest(key)!==text||draftFiles(key)!==files||filesBusy(key)||mode!==db.mode))||
  prepared&&!followup&&(t.messages.length!==prepared.priorCount||(t.thread||null)!==prepared.thread))
  throw Error('Условия запуска изменились. Проверь задачу и открой контекст заново.')
 if(resume){if(prepared.files?.length&&prepared.files===draftFiles(key))clearFiles(key)
  dismiss();return execute(p,t,text,'team',false,prepared)}
 if(prepared)p.previewContext=prepared.always
 if(reviewOnly){
  if(files.length&&files===draftFiles(key))clearFiles(key)
  dismiss()
  return execute(p,t,text,mode,true,prepared)
 }
 if(computer)computerChoice=null
 if(isNew){
  p.counter++;p.tasks.unshift(t);delete p.nextAccess
 }else if(t.title==='Новая задача'&&!t.messages.length)t.title=text.slice(0,90)
 p.sel=t.id;drafts.delete(key);clearFiles(key);reviewDrafts.delete(key);dismiss()
 if(delayed)return enqueue(p,t,text,prepared,files,followup||!!t.followups?.length)
 if(followup&&prepared)continuePlan(t,prepared)
 await execute(p,t,text,mode,false,prepared,files)
}
async function command(cmd,arg){
 const p=project(),t=task()
 if(cmd==='workbench')return workbenchOpen(arg)
 if(cmd==='servers')return openServers()
 if(cmd==='insights')return openInsights()
 if(cmd==='export-chat')return exportTranscript()
 if(['direct-save','terminal','terminal-launch','active-runs','run-jump'].includes(cmd))return directCommand(cmd,arg)
 if(cmd==='changes')return openChanges()
 if(cmd.startsWith('followup-'))return followupAction(t,cmd,arg)
 if(cmd==='agents'||cmd.startsWith('agents-'))return agentCommand(cmd,arg)
 if(cmd.startsWith('attach-'))return attachmentAction(cmd,arg)
 if(cmd==='team-context'||cmd==='team-edit')return teamNavigate(contextView,cmd==='team-edit'?null:arg)
 if(cmd==='team-resume')return resumeTeam(p,t)
 if(cmd.startsWith('team-'))return teamAction(cmd,arg)
 if(cmd.startsWith('link-'))return linkAction(cmd,arg)
 if(cmd.startsWith('skill-'))return skillAction(cmd,arg)
 if(cmd.startsWith('ctx-'))return contextAction(cmd,arg)
 if(cmd.startsWith('mem-'))return memoryAction(cmd,arg)
 if(cmd.startsWith('inbox-'))return inboxAction(cmd,arg)
 if(cmd.startsWith('portable-'))return portableAction(cmd)
 switch(cmd){
 case 'withdraw':return withdraw(t)
 case 'retryReview':{
  if(!t?.needsReview||t.pending||!t.last?.reviewer)return
  if(projectBusy(p)||queued(p).length||overlappingProject(p))return notice('Дождись завершения работы в этой папке.')
  if(account.auth!=='chatgpt'||!account.models?.length){accountDialog();return}
  const original=t.messages.findLast(m=>m.role==='user')
  const files=retryAttachments.get(t)||(original?.files?.length?draftFiles(t.id):[])
  if(original?.files?.length&&!files.length)return notice('Прикрепи исходные файлы заново и нажми «Повторить только ревью».')
  if(original&&(p.previewContext||t.retryPreview||t.last.preview||original.files?.length))return openContext({p,t,files,key:t.id,text:original.text,access:effective(t),mode:'deep',reviewOnly:true})
  if(original)return execute(p,t,original.text,'deep',true)
  return
 }
 case 'answer':case 'decline':return answerQuestion(p,t,cmd==='decline')
 case 'close':
  if(skillOpen(skillView)&&skillView.ctx)return skillAction('skill-back')
  modal.close();return
 case 'folder':return openFolder()
 case 'new':if(p){await selectTask('new');$('#input')?.focus()}return
 case 'chat':case 'board':return changeView(cmd,true)
 case 'task':return selectTask(arg)
 case 'targetSet':await selectTask(arg,true);$('#input')?.focus();return
 case 'context':return submit(undefined,true)
 case 'confirmPreview':return submit(arg,true)
 case 'send':return submit()
 case 'confirmSend':return submit(arg)
 case 'stop':return stopTask(p,t)
 case 'computer':return computerDialog()
 case 'computer-on':return chooseComputer()
 case 'computer-off':return clearComputer()
 case 'computer-stop':return stopComputer()
 case 'account':accountDialog();return
 case 'refresh':await inspectCodex();return
 case 'project':
  if(arg===p.id&&!modal.open){collapsed=!collapsed;render();return}
  db.pid=arg;db.mode=project()?.mode||'auto';collapsed=false;getSkills(project());return changeView('chat',true)
 case 'projects':popup('Проекты',db.projects.map(r=>option('project:'+r.id,esc(r.name),esc(r.cwd),'folder')).join('')+option('folder','Открыть папку',null,'plus'));return
 case 'target':picker();return
 case 'search':picker(true);return
 case 'access':accessDialog();return
 case 'permit':return permit(arg)
 case 'mode':modeDialog();return
 case 'modeSet':return arg==='direct'?directDialog():setMode(p,arg)
 case 'memory':openMemory();return
 case 'task-outcomes':return openMemory('outcomes',t.id)
 case 'note':editNote(null,t?.messages[arg]?.text);return
 case 'editNote':editNote(Number(arg));return
 case 'storeNote':{
   const n={title:$('#memo-title').value.trim(),text:$('#memo-text').value.trim(),pinned:$('#pin').checked}
   if(!n.title||!n.text){$(!n.title?'#memo-title':'#memo-text').focus();return}
   if(n.pinned&&p.memo.filter((m,i)=>m.pinned&&String(i)!==arg).length>=3)return popup('Закреплено три записи',paragraph('Сначала открепи одну из постоянных заметок.')+action('memory','К заметкам'))
   if(arg){if(p.memo[arg].outdated)n.outdated=p.memo[arg].outdated;p.memo[Number(arg)]=n}else p.memo.unshift(n)
   await persist();render();memoryDialog();return
 }
 case 'deleteNote':popup('Удалить запись?',paragraph(esc(p.memo[arg].title))+actions('removeNote:'+arg,'Удалить','memory','Отмена'));return
 case 'removeNote':p.memo.splice(Number(arg),1);await persist();render();memoryDialog();return
 case 'skills':return skillsDialog()
 case 'pinSkill':
   p.pinned??=[]
   if(!p.pinned.includes(arg)&&!catalog[p.id]?.includes(arg))return
   if(p.pinned.includes(arg))p.pinned=p.pinned.filter(n=>n!==arg)
   else if(p.pinned.length<3)p.pinned.push(arg)
   else return popup('Закреплено три навыка',paragraph('Сначала сними закрепление с одного из них.')+action('skills','К навыкам'))
   await persist();return skillsDialog()
 case 'runs':return showRuns(p,t)
 case 'log':popup('Журнал действий',option('agents-task','Агенты и файлы','Действия каждого исполнителя','bot')+option('runs','История запусков','Переходы между этапами, ответы и проверки','list-tree')+(t?.log.length?[...t.log].reverse().map(e=>pair(esc(e.time),esc(e.text))).join(''):paragraph('Запусков пока не было.')));return
 case 'route':popup('Последний запуск',pair(esc(modelTitle(t.last.id))+' · '+esc(t.last.effort),esc(t.last.why))+
 (t.last.reviewer?pair('Проверка',esc(modelTitle(t.last.reviewer))+(t.last.reviewEffort?' · '+esc(t.last.reviewEffort):'')+' · только чтение'):'')+
 contextRoute(t.last)+memoryRoute(t)+pair('Выбранные записи',esc(t.last.memo.join(' · ')||'Нет совпадений'))+pair('Выбранные навыки',esc(t.last.skills.join(' · ')||'Подбор средствами Codex'))+option('log','Журнал действий',null,'terminal'));return
 case 'recover-art':return recoverGenerated(p,t)
 case 'more':popup(t.id,option('title','Переименовать','', 'pencil')+
 option('export-chat','Сохранить переписку','Текст всех сообщений без вложений · Markdown','file-down')+
 (!live.has(t.id)&&!t.remote&&!t.portable&&t.thread?option('recover-art','Найти изображения в Codex','Последние 50 ходов этой сессии · без новой генерации','image'):'')+
 (!t.private&&!t.portable?option('task-outcomes','Итоги задачи','Решения, файлы и проверки','list-checks'):'')+
 option('log','Журнал действий','','terminal')+option('portable-open','Между компьютерами','','monitor-smartphone')+
 (!live.has(t.id)&&!t.pending&&!hasFollowups(t)&&t.thread?option('fresh','Начать чистую сессию','Сохранить переписку и передать до 6 последних актуальных сообщений','refresh-cw'):''));return
 case 'fresh':
  if(live.has(t.id)||t.pending||hasFollowups(t))return notice('Сначала дождись завершения очереди.')
  delete t.thread;record(t,'Следующий запрос начнёт новую сессию');dismiss();break
 case 'title':popup('Название задачи','<input id="name" aria-label="Название" maxlength="100" value="'+esc(t.title)+'">'+actions('rename','Сохранить','close','Отмена'));return
 case 'rename':if(!$('#name').value.trim())return;t.title=$('#name').value.trim();dismiss();break
 case 'suggest':case 'retry':{
  if(cmd==='retry'&&hasDraft(activeId()))return notice('В поле есть черновик. Сначала отправь его или скопируй и очисти поле.')
  const v=cmd==='suggest'?examples[arg]:t.messages.filter(m=>m.role==='user').at(-1)?.text
  if(cmd==='retry'&&retryAttachments.has(t)&&!draftFiles().length)setDraftFiles(activeId(),retryAttachments.get(t))
  if(cmd==='retry'&&t.retryPreview)reviewDrafts.add(t.id)
  if(v){drafts.set(activeId(),v);$('#input').value=v;resize();refreshSkillSuggestion();refreshAuto();$('#input').focus()}
  return
 }
 case 'about':popup('Herness · '+appVersion,pair('Папка → задача → сессия','Открой папку и создай задачу. Её история и заметки останутся в локальной SQLite. Codex читает правила AGENTS.md в проекте.')+
 pair('Агенты','История исполнителей проекта открывается в боковом меню. У каждого ответа значок часов показывает действия конкретного запуска, файлы и ошибки. Обновление Graphify выполняется в фоне.')+
 pair('Ход работы','План, публичные пояснения и действия появляются по мере получения от Codex. Кнопка «Остановить» или '+(platform==='macOS'?'⌘':'Ctrl')+' + . прерывает запуск. Уже выполненные действия остаются.')+
 pair('Компьютер и браузер','Нажми на курсор рядом со скрепкой. Разрешение действует один запуск. Каждый шаг требует отдельного подтверждения. Снимок всего основного экрана передаётся в Codex.')+
 pair('Вложения','Используй скрепку, перетащи файлы в чат или вставь скриншот. Принимаются PNG, JPEG, GIF, WebP, текст UTF-8 и основной текст DOCX. Вложения получат все участники запуска.')+
 pair('Контекст','Напиши запрос и нажми «Контекст». Проверь объём текста, источники и навыки. Можно включить предпросмотр перед каждой отправкой в этом проекте.')+
 pair('Память проекта','Ищи по словам и по смыслу. В «Итогах» собраны решения, их причины, изменённые файлы и проверки. В хронологии можно отметить устаревшие записи. Graphify строит карту кода на компьютере без подписки.')+
 pair('Навыки','Подсказки появляются при вводе задачи. В каталоге можно прочитать весь навык. Для установки в проект нужно отдельное подтверждение.')+
 pair('Очередь проекта','Пока агент работает, отправь следующее сообщение в этом чате или создай новую задачу. Запросы выполняются по порядку. Ошибка, остановка или перезапуск ставит очередь на паузу. Независимые проекты работают параллельно.')+
 pair('События','Здесь видны завершённые задачи и вопросы. Нажми на колокольчик, чтобы настроить уведомления и имя этого устройства.')+
 pair('Команда','Выбери режим «Команда», проверь план работ и задай резерв подписки. Завершённые этапы сохраняются при паузе.')+
 pair('Компьютеры','Подключи свой сервер и подтверди второе устройство. Разреши нужные проекты на исполнителе. Для ручной передачи через JSON используй раздел «Между компьютерами». Код синхронизируется через Git.')+
 pair('Приватность','Сообщения и заметки хранятся локально без шифрования приложения. Запрос, выбранный контекст и данные, которые читает Codex, обрабатываются сервисом Codex.'));return
 case 'left':if(innerWidth<=900)panel=panel==='left'?'':'left';else folded=!folded;break
 case 'right':if(innerWidth<=1100)panel=panel==='right'?'':'right';else hideRight=!hideRight;break
 case 'dismiss':panel='';break
 default:return
 }
 render();await persist()
}
function fail(e){popup('Не удалось выполнить действие',paragraph(esc(String(e)))+action('close','Закрыть'))}
function onBackdrop(e){
 if(e.target!==modal)return false
 const r=modal.getBoundingClientRect()
 return e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom
}
let backdropStart=false
modal.addEventListener('pointerdown',e=>{backdropStart=onBackdrop(e)})
document.addEventListener('click',e=>{
 const button=e.target.closest('button[data-do]')
 if(button){const [cmd,arg]=button.dataset.do.split(':');command(cmd,arg).catch(fail)}
 else if(backdropStart&&onBackdrop(e))modal.querySelector('header [data-do="close"]')?.click()
 backdropStart=false
})
document.addEventListener('input',e=>{
 if(e.target.id==='input'){drafts.set(activeId(),e.target.value);resize();refreshSkillSuggestion();refreshAuto()}
 if(e.target.id==='query'){
  const q=e.target.value.toLowerCase().trim()
  document.querySelectorAll('#results button').forEach(b=>b.hidden=!b.textContent.toLowerCase().includes(q))
  $('#none').hidden=!!$('#results button:not([hidden])')
 }
})
document.addEventListener('keydown',e=>{
 if(e.isComposing)return
 if((e.metaKey||e.ctrlKey)&&e.code==='Period'&&(computerRun()||live.has(activeId()))){
  e.preventDefault();(computerRun()?stopComputer():stopTask(project(),task())).catch(fail);return
 }
 if(modal.open){
  if(e.key==='Enter'&&e.target.matches('#query,#name,#memo-title,#inbox-device-name,#portable-title')){
   e.preventDefault()
   modal.querySelector(e.target.id==='query'?'#results button:not([hidden])':'button.primary')?.click()
  }
  return
 }
 if(e.isTrusted&&project()&&(e.ctrlKey||e.metaKey)&&['KeyP','Backquote'].includes(e.code)&&!e.shiftKey&&!e.altKey){
  e.preventDefault()
  if(!e.repeat)workbenchOpen(e.code==='Backquote'?'console':'quick')
  return
 }
 const hot=(e.ctrlKey||e.metaKey)&&({KeyN:'new',KeyK:'search',KeyO:'folder'}[e.code])
 if(hot){e.preventDefault();command(hot).catch(fail);return}
 if(e.key==='Escape'&&panel){panel='';render()}
 if(e.target.id==='input'&&e.key==='Enter'&&!e.shiftKey){e.preventDefault();submit().catch(fail)}
})
window.addEventListener('resize',()=>{if(panel&&innerWidth>(panel==='left'?900:1100)){panel='';render()}resize()})
async function init(){
 db={...db,...await invoke('load_state')}
 inboxInit();initAttachments()
 if(!project()&&db.projects.length)db.pid=db.projects[0].id
 if(project())project().mode??=db.mode
 let changed=false
 for(const p of db.projects)for(const t of p.tasks){
  if(t.phoneRun){delete t.phoneRun;changed=true}
  if(t.team?.state==='active'){
   t.team.state='paused';changed=true
   for(const s of t.team.steps)if(s.state==='active')s.state='paused'
  }
  if(t.remote&&!t.remote.closed&&['paused','active','waiting','error','done'].includes(t.state)){
   if(['active','waiting'].includes(t.state)){t.state='paused';t.error='Удалённый запуск прерван. Проверь состояние проекта.'}
   updateRemote(p,t);changed=true
  }
  if(t.state==='queued'){t.state='paused';changed=true}
  for(const q of t.followups||[])if(!q.paused){q.paused=true;changed=true}
  if(['active','waiting'].includes(t.state)){t.state='paused';t.error='Предыдущий запуск прерван. Проверь состояние проекта.';changed=true}
 }
 if(changed)await persist()
 inspectCodex();getSkills(project());render(true)
 if(db.network?.enabled)linkInit().catch(e=>notice(String(e)))
 window.__TAURI__.event.listen('editor-close',()=>{
  const names=[...editedDesks].map(d=>d.title)
  notice('Есть несохранённые правки в редакторе'+(names.length?' · '+names.join(', '):'')+'. Сохрани их или закрой вкладки.')
 })
 window.__TAURI__.event.listen('relay-setup-busy',()=>notice('Дождись завершения настройки Relay.'))
 window.__TAURI__.event.listen('busy-close',()=>notice('Сначала останови активные задачи или дождись ответа.'))
}
init().catch(fail)
