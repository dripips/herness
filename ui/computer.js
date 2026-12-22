// A choice belongs to the current composer, never to a stored task or a queue entry.
let computerChoice=null
function computerBlock(){
 const t=task(),p=project()
 if(!p||t?.remote||t?.portable)return 'Выбери локальную задачу на этом компьютере.'
 if(effective()!=='project')return 'Для этого режима выбери доступ «Рабочая папка».'
 if(db.mode==='team')return 'Выбери режим с одним исполнителем. Ревьюер не управляет компьютером.'
 if(t?.pending||live.size||queued(p).length)return 'Дождись завершения текущих запусков и очереди.'
 return ''
}
function computerChosen(){
 if(!computerChoice)return false
 if(computerChoice.key!==activeId()||computerChoice.project!==project()||computerChoice.task!==task()||view!=='chat'||computerBlock()){
  computerChoice=null
  return false
 }
 return true
}
function computerToggle(){
 const on=computerChosen(),label='Управление компьютером и браузером'
 return `<button class="ib computer-toggle" data-do="computer" title="${label}" aria-label="${label}" aria-pressed="${on}">${icon('mouse-pointer-click',18)}</button>`
}
function computerNote(){
 return computerChosen()?`<button class="computer-note" data-do="computer-off" title="Отключить управление">${icon('monitor-check',16)}<span>Компьютер · один запуск</span><b>Отключить</b>${icon('x',14)}</button>`:''
}
function computerDialog(){
 if(computerChosen())return clearComputer()
 const reason=computerBlock()
 const hint=platform==='macOS'?'На Mac для снимков нужна «Запись экрана», для ввода — «Универсальный доступ».':'В Windows ввод работает в обычных окнах текущего пользователя.'
 popup('Компьютер и браузер',`<div class="computer-info">
  <div>${icon('monitor',19)}<span><b>Основной экран</b>Каждый разрешённый снимок видимой области целиком передаётся в Codex. Скрой пароли, переписки и уведомления.</span></div>
  <div>${icon('mouse-pointer-click',19)}<span><b>Управление с подтверждением</b>Открытие ссылки, снимок, движения мыши, клики, прокрутку и ввод нужно разрешать по одному. Ссылка сразу откроется в браузере по умолчанию. Для других действий у тебя будет 3 секунды, чтобы выбрать окно.</span></div>
  <div>${icon('shield-check',19)}<span><b>Только для следующего запроса</b>Отказ отключит управление. Чтобы прервать задачу целиком, нажми «Стоп». ${hint}</span></div>
 </div>`+(reason?paragraph(reason)+`<div class="end">${action('close','Понятно')}</div>`:actions('computer-on','Включить на один запуск','close','Отмена')))
}
function clearComputer(){
 computerChoice=null
 dismiss();render();$('#input')?.focus()
}
function chooseComputer(){
 const reason=computerBlock()
 if(reason)return notice(reason)
 computerChoice={key:activeId(),project:project(),task:task()}
 dismiss();render();$('#input')?.focus()
}
function computerRun(){
 for(const job of live.values())if(job.control)return job
}
function computerStop(){
 const job=computerRun()
 return job?`<button class="computer-stop" data-do="computer-stop" title="Остановить задачу ${esc(job.control.t.id)}" aria-label="Остановить управление компьютером">${icon('square',13)}<span>${job.cancelling?'Остановка…':'Стоп'}</span></button>`:''
}
async function stopTask(p,t){
 const job=live.get(t?.id)
 if(!job||job.cancelling)return
 job.cancelling=true;job.status='Останавливаю…';updateLive(t)
 if(job.runId){
  const runId=job.runId
  try{await invoke('stop',{cwd:p.cwd,id:t.id,runId})}
  catch(e){if(live.get(t.id)===job&&job.runId===runId){job.cancelling=false;job.status='Не удалось остановить';updateLive(t);throw e}}
 }
}
function stopComputer(){
 const active=computerRun()?.control
 if(active)return stopTask(active.p,active.t)
}
