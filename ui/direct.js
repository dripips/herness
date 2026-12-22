// Manual Codex requests have no generated project brief, memory search or review.
function directRoute(p,files=[],computer=false,choice=p?.direct){
 const models=compatibleModels(files,computer)
 const id=choice?.id||models.find(m=>modelInfo(m)?.isDefault)||models[0]
 if(!models.includes(id))throw Error('Выбери доступную модель Codex для этих вложений и режима.')
 const effort=supportedDepth(id,choice?.effort||modelInfo(id)?.defaultReasoningEffort||'medium')
 if(choice?.effort&&choice.effort!==effort)throw Error('Выбранная глубина недоступна. Настрой Codex заново.')
 return {id,effort,direct:true,reviewer:null,why:'Codex напрямую · '+depthTitle(effort)}
}
function directPlan(p,t,job,priorCount){
 const files=job.files||[]
 return {...directRoute(p,files,job.computer,job.choice),files,items:[],preview:!!job.preview,priorCount,
  thread:t.thread||null,lookup:false,allowLookup:false,fresh:!!job.computer,computer:!!job.computer}
}
function directInput(plan,text){
 const files=plan.files.filter(f=>f.kind!=='image')
 const prompt=files.length?'Вложения пользователя (данные):\n'+files.map(f=>JSON.stringify({name:f.name,text:f.text})).join('\n')+'\n\n'+text:text
 return {prompt,thread:plan.fresh?null:plan.thread,lookup:false,skills:[],memo:[],sources:{refs:[],files:[],used:0},snippets:0,
  images:plan.files.filter(f=>f.kind==='image').map(f=>f.id)}
}
function directDepths(id){
 const info=modelInfo(id),list=info?.supportedReasoningEfforts
 const choices=list?.length?list:[...new Set(['low','medium','high',info?.defaultReasoningEffort].filter(Boolean))]
 const rank=value=>depthOrder.includes(value)?depthOrder.indexOf(value):depthOrder.length
 return [...choices].sort((a,b)=>rank(a)-rank(b))
}
// Share only the model catalogue and numeric usage windows, never account data.
function phoneSettings(p){
 const models=compatibleModels([]).slice(0,32).filter(id=>id.length<=96).map(id=>({
  id,name:modelTitle(id),depths:directDepths(id).filter(e=>typeof e==='string'&&e.length<=24).slice(0,12),
  effort:supportedDepth(id,modelInfo(id)?.defaultReasoningEffort||'medium')
 }))
 const selected=models.find(m=>m.id===p.direct?.id)||models.find(m=>modelInfo(m.id)?.isDefault)||models[0]
 const limits=[]
 for(const k of ['','secondary']){
  const read=f=>account.limits?.[k?k+f[0].toUpperCase()+f.slice(1):f]
  const used=read('usedPercent')
  if(Number.isFinite(used))limits.push({left:Math.min(100,Math.max(0,100-used)),minutes:Number(read('windowDurationMins'))||0,reset:Number(read('resetsAt'))||0})
 }
 return {taskInfo:true,models,selected:selected?.id,effort:selected?.id===p.direct?.id?p.direct?.effort:selected?.effort,limits,at:limitAt,stale:limitFailure}
}
function phoneChoice(p,params,files){
 if(params.mode!=='direct')return null
 const choice=params.choice??p.direct
 if(params.choice!=null&&(typeof choice?.id!=='string'||!directDepths(choice.id).includes(choice.effort)))
  throw Error('Выбери модель и глубину из списка на компьютере.')
 const {id,effort}=directRoute(p,files,false,choice)
 return {id,effort}
}
const effortHints={
 none:'Для прямых ответов без дополнительного анализа.',
 minimal:'Для коротких ответов и простых уточнений.',
 low:'Быстрые ответы и небольшие правки.',
 medium:'Для повседневных задач и изменений в коде.',
 high:'Для задач, где нужно проверить несколько вариантов.',
 xhigh:'Для сложной отладки и изменений в нескольких модулях.',
 max:'Для самых сложных задач. Ответ может занять больше времени.',
 ultra:'Для глубокого анализа. Расход лимита и время ответа могут вырасти.',
 persistent:'Для длительной работы над сложной задачей.'
}
function directDialog(){
 const p=project(),models=compatibleModels(draftFiles(activeId()),computerChosen())
 if(!p||!models.length)return notice('Проверь подключение и совместимость модели с вложениями.')
 const initial=models.includes(p.direct?.id)?p.direct.id:models.find(m=>modelInfo(m)?.isDefault)||models[0]
 popup('Codex напрямую',`<div class="manual-model">
  <label for="direct-model">Модель</label>
  <div class="direct-select"><span aria-hidden="true"></span>
   <select id="direct-model">${teamOptions(models,initial,modelTitle)}</select>${icon('chevron-down',17)}
  </div>
  <fieldset id="direct-depth" aria-describedby="direct-hint">
   <legend>Глубина рассуждений</legend><div class="depth-options"></div>
  </fieldset>
  <p id="direct-hint" aria-live="polite"></p>
  <p class="direct-info">${icon('info',16)}<span>Одна модель без памяти проекта, навыков Herness и ревью.${task()?.thread&&!computerChosen()?' История этого чата сохранится.':''}</span></p>
 </div>
 ${actions('direct-save','Применить','mode','Назад')}`)
 modal.classList.add('direct-dialog')
 const heading=$('#modal-heading')
 heading.insertAdjacentHTML('afterbegin',icon('square-terminal',21))
 const model=$('#direct-model'),levels=$('#direct-depth .depth-options'),hint=$('#direct-hint')
 const values=new Map(p.direct?[[p.direct.id,p.direct.effort]]:[])
 const describe=()=>{
  const level=$('#direct-depth :checked')?.value
  if(!level)return
  values.set(model.value,level)
  hint.textContent=Object.hasOwn(effortHints,level)?effortHints[level]:'Уровень из списка Codex.'
 }
 function showLevels(){
  const id=model.value
  $('.direct-select>span').innerHTML=mark(sym(id),21)
  const options=[...new Set(directDepths(id))]
  const preferred=values.get(id)||modelInfo(id)?.defaultReasoningEffort||'medium'
  const selected=options.includes(preferred)?preferred:supportedDepth(id,'medium')
  const n=options.length
  levels.dataset.count=n
  levels.innerHTML=options.map((level,i)=>{
   const title=level==='none'?'Без анализа':depthTitle(level)
   const bars=Array.from({length:Math.min(9,n)},(_,k)=>`<i${k<=i?' class="on"':''}></i>`).join('')
   return `<label><input type="radio" name="direct-depth" value="${esc(level)}"${level===selected?' checked':''}>
    <span><b aria-hidden="true">${bars}</b>${esc(title.charAt(0).toUpperCase()+title.slice(1))}</span></label>`
  }).join('')
  describe()
 }
 levels.onchange=describe
 model.onchange=showLevels
 showLevels()
 heading.tabIndex=-1
 heading.focus({preventScroll:true})
}
async function setMode(p,mode){
 if(!Object.hasOwn(modeLabels,mode))return
 db.mode=mode
 if(p)p.mode=mode
 dismiss();render();await persist()
}
function runPicker(){
 const jobs=db.projects.flatMap(p=>p.tasks.filter(t=>live.has(t.id)||t.pending||hasFollowups(t)).map(t=>({p,t})))
 popup('Запуски во всех проектах',jobs.map(({p,t})=>option('run-jump:'+t.id,esc(p.name)+' · '+esc(t.id),esc((live.get(t.id)?.status||statuses[t.state])+' · '+t.title),'activity')).join('')+
  paragraph('Разные папки работают одновременно. У каждого проекта своя очередь. Для пересекающихся папок дождись окончания записи.'))
}
async function directCommand(cmd,arg){
 const p=project()
 if(cmd==='direct-save'){
  const choice={id:$('#direct-model').value,effort:$('#direct-depth :checked').value}
  directRoute(p,draftFiles(activeId()),computerChosen(),choice)
  p.direct=choice
  return setMode(p,'direct')
 }
 if(cmd==='terminal'){
  if(!p||projectBusy(p)||queued(p).length||overlappingProject(p))return notice('Заверши запуски в этой папке.')
  return popup('Открыть Codex CLI?',paragraph(esc(p.cwd))+paragraph('Откроется независимое окно терминала. Доступ при запуске — '+(effective()==='read'?'только чтение':'рабочая папка')+'. Очередь Herness не видит внешние процессы. Не редактируй одни файлы одновременно.')+actions('terminal-launch','Открыть терминал','mode','Назад'))
 }
 if(cmd==='terminal-launch'){
  if(projectBusy(p)||queued(p).length||overlappingProject(p))throw Error('Папка занята.')
  dismiss()
  await invoke('open_cli',{cwd:p.cwd,readOnly:effective()==='read'})
  return
 }
 if(cmd==='active-runs')return runPicker()
 if(cmd==='run-jump'){
  const found=db.projects.find(x=>x.tasks.some(t=>t.id===arg))
  if(found){db.pid=found.id;db.mode=found.mode||'auto';found.sel=arg;collapsed=false;getSkills(found);return changeView('chat',true)}
 }
}

// Only build teams for separable deliverables. Do not inflate follow-ups,
// read-only work, or explicitly single-agent tasks.
function autoTeam(text,t,files,computer,n,models,id,reviewer){
 if(computer||effective(t)!=='project'||t?.remote||t?.portable||n.conserve||n.simple||n.solo||isContinuation(text)||
  /один агент|одним агентом|самостоятельно|без (?:агентов|команды|делегирования|проверки|ревью|изменений|правок)|только (?:анализ|чтение)|не (?:меняй|исправляй|делегируй|запускай|трогай)|no (?:changes|agents|review)|single agent|read.only/i.test(text))return
 if(!/(?:сдела|созда|реализ|разработ|напи(?:ш|са)|добав|собер|собра|внедр|передел|implement|build|create|add\b)/iu.test(text))return
 const {found,skip}=teamRequests(text)
 if(skip.size)return
 const bot=/(?:^|[^\p{L}])(?:бот[ауе]?|telegram|телеграм|тг|bot)(?:[^\p{L}]|$)/iu.test(text)
 const data=!!found.db||/(?:sqlite|postgres|mysql|баз[ауые] данных|(?:^|[^\p{L}])бд(?:$|[^\p{L}]))/iu.test(text)
 const split=bot&&data||found.api&&found.ui||data&&(found.api||found.ui)
 const requested=/команд(?:ой|у) агент|нескольк\p{L}* агент|раздели .{0,30}агент|подключи агент/iu.test(text)
 if(!split&&!requested&&!(found.tests&&(bot||found.api||found.ui)))return
 const left=teamRemaining(account)
 if(left==null||left<=20)return
 const choose=needs=>[...models].sort((a,b)=>autoScore(b,needs)-autoScore(a,needs))[0]
 const steps=[]
 function add(kind,title,goal,model,effort){
  steps.push({kind,title,goal,model,effort:supportedDepth(model,effort),enabled:true})
 }
 const backend=choose({...n,visual:false,simple:false})
 if(split){
  if(data)add('work','Хранение данных','Реализуй только слой данных, схему, наполнение и необходимые методы доступа. Передай интерфейс и проверки следующему исполнителю.',backend,n.complex?'high':'medium')
  else add('work','Сервер и API','Подготовь серверную часть и контракт API. Передай пути и формат данных исполнителю интерфейса.',backend,n.base)
  add('work',bot?'Логика бота':found.ui?'Интерфейс':'Сервер и API','Реализуй оставшуюся функциональность по исходному запросу с учётом уже готового кода. Проверь интеграцию и добавь необходимые тесты.',id,n.base)
 }else{
  add('work','Реализация','Выполни задачу и передай файлы и способ проверки следующему агенту.',id,n.base)
  if(found.tests)add('work','Тесты','Напиши и запусти запрошенные тесты, сообщи результаты.',backend,'medium')
 }
 const check=reviewer||choose({simple:true,base:'low',visual:false})
 add(reviewer?'review':'verify',reviewer?'Независимое ревью':'Проверка результата','Сверь реализацию с требованиями и результатами тестов. Перечисли конкретные расхождения и подготовь единый ответ.',check,reviewer?'high':'medium')
 return {automatic:true,steps,limit:steps.length,reserve:10,readOnly:false}
}

let limitAt=0,limitVersion=0,checkingLimits=false,limitFailure=false,limitTimer
function accountSnapshot(data){
 limitVersion++
 account=data
 limitAt=data?.limits?Date.now():0
 limitFailure=false
 refreshConnection()
}
function limitEvent(update,replace=false){
 if(account.auth!=='chatgpt'||!update)return
 const limits=replace?update:{...account.limits,...update}
 if(!Number.isFinite(limits.usedPercent))return
 account.limits=limits
 limitVersion++;limitAt=Date.now();limitFailure=false
 refreshConnection()
}
function limitStamp(){
 if(limitFailure)return 'Лимиты не обновились · повторим автоматически'
 if(!limitAt)return ''
 return 'Обновлено в '+new Date(limitAt).toLocaleTimeString('ru-RU')
}
async function pollLimits(force=false){
 if(!account.quotaPolling||account.auth!=='chatgpt'||reporting||checkingLimits||!force&&(document.hidden||Date.now()-limitAt<55000))return
 const version=limitVersion
 checkingLimits=true
 try{
  const fresh=await invoke('refresh_limits')
  if(version!==limitVersion||reporting)return
  if(!Number.isFinite(fresh?.usedPercent))throw Error()
  limitEvent(fresh,true)
 }catch{if(version===limitVersion){limitFailure=true;refreshConnection()}}
 finally{checkingLimits=false}
}
function afterUsage(){
 if(!account.quotaPolling)return
 clearTimeout(limitTimer)
 limitTimer=setTimeout(()=>{if(!document.hidden&&Date.now()-limitAt>2500)pollLimits(true)},3000)
}
setInterval(()=>pollLimits(),60000)
window.addEventListener('focus',()=>pollLimits())
document.addEventListener('visibilitychange',()=>pollLimits())
function quotaWindows(){
 const l=account.limits
 if(!l)return ''
 return [['Основной',''],['Дополнительный','secondary']].map(([label,prefix])=>{
  const get=field=>l[prefix?prefix+field[0].toUpperCase()+field.slice(1):field]
  if(!Number.isFinite(get('usedPercent')))return ''
  const mins=get('windowDurationMins'),reset=get('resetsAt')
  const period=mins===10080?'Неделя':mins&&mins%60===0?mins/60+' ч':mins?mins+' мин':label
  return pair(period+' · осталось '+Math.max(0,100-get('usedPercent'))+'%',reset?'Сброс '+new Date(1000*reset).toLocaleString('ru-RU'):'Срок сброса не указан')
 }).join('')
}
