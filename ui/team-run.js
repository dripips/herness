// A confirmed group of steps has one local queue slot. Every native launch has
// a distinct run id. Only the primary worker can resume the original thread.
const teamSteps=team=>team.steps.filter(s=>s.enabled)
function stepAccess(team,s,access){
 if(team.readOnly||s.kind!=='work'||access==='read')return 'read'
 return access==='full'&&teamSteps(team).find(x=>x.kind==='work')===s?'full':'project'
}
function teamRemaining(acct){
 const l=acct?.limits
 if(!Number.isFinite(l?.usedPercent))return null
 return Math.max(0,Math.min(100,100-Math.max(l.usedPercent,l.secondaryUsedPercent||0)))
}
function teamBudgetProblem(team,acct){
 if(acct?.auth!=='chatgpt')return 'Проверь вход в Codex через ChatGPT.'
 const left=teamRemaining(acct)
 if(left===null&&team.reserve)return 'Нет данных о лимите. Обнови подключение или выбери резерв 0%.'
 if(left!==null&&left<=team.reserve)return 'Доступно '+number(left)+'%. Достигнут заданный резерв подписки.'
 return ''
}
function teamProblem(team,access){
 const steps=teamSteps(team)
 if(!Number.isInteger(team.limit)||team.limit<1||team.limit>5||!Number.isFinite(team.reserve)||team.reserve<0||team.reserve>100)return 'Проверь бюджет команды.'
 if(steps.length>team.limit)return 'Запланировано больше запусков, чем разрешено. Отключи этап или повысь лимит.'
 if(!steps.length||!team.resume&&!steps.some(s=>s.kind==='work'))return 'Оставь хотя бы одного исполнителя.'
 if(!Object.hasOwn(accessLabels,access)||steps.some(s=>!['work','analysis','verify','review'].includes(s.kind)||!s.goal?.trim()||s.goal.length>1200))return 'Укажи цель каждого этапа.'
 if(steps.some(s=>!account.models?.includes(s.model)||!teamDepths(s.model).includes(s.effort)))return 'Выбери доступные модели и уровни рассуждений.'
 return teamBudgetProblem(team,account)
}
function teamSnapshot(v){
 const old=v.t.team,team=buildTeam(v.p,v.t,v.text,v.plan)
 if(!v.resume)return team
 const models=compatibleModels(v.plan.files)
 const remaining=old.steps.filter(s=>s.state!=='done').map(({title,goal,model,effort,kind})=>({
  title,goal,kind,effort,enabled:true,model:models.includes(model)?model:models[0]
 }))
 return {readOnly:old.readOnly,reserve:old.reserve,limit:remaining.length,steps:remaining,resume:true}
}
async function resumeTeam(p,t){
 if(!t?.team||live.has(t.id)||t.pending||!['error','paused'].includes(t.team.state))return
 if(projectBusy(p)||queued(p).length||overlappingProject(p))return notice('Сначала дождись завершения других задач этой папки.')
 await inspectCodex()
 if(task()!==t||!account.models?.length||account.auth!=='chatgpt')return accountDialog()
 const original=t.messages[t.team.origin]
 if(original?.role!=='user')return notice('Исходное задание недоступно.')
 const files=retryAttachments.get(t)||(original.files?.length?draftFiles(t.id):[])
 if(original.files?.length&&!files.length)return notice('Заново прикрепи материалы исходной задачи и нажми «Продолжить с паузы».')
 return openContext({p,t,files,text:original.text,access:effective(t),key:t.id,mode:'team',resume:true})
}
function teamInputs(p,t,plan,text,s,previous=[]){
 const steps=teamSteps(plan.team),first=steps.find(k=>k.kind==='work')
 const primary=s===first
 const access=stepAccess(plan.team,s,effective(t))
 const last=s===steps.at(-1)
 const prior=previous.flatMap(k=>{
  const m=t.messages[k.message]
  if(!m||m.role!=='assistant'||t.outdated?.[(m.review?'review':'assistant')+':'+k.message])return []
  const checks=(t.observations||[]).filter(o=>o.runId===m.runId&&o.kind==='tests').slice(-4).map(o=>String(o.text).slice(0,180))
  return [[k.title,tailText(m.text).slice(-1600).replace(/^[\uDC00-\uDFFF]/,''),checks]]
 })
 const others=steps.filter(step=>step!==s).map(step=>step.title)
 const brief=[
  'Этап команды «'+s.title+'». Твоя задача — '+s.goal.trim(),
  access==='read'?'Только чтение. Не меняй файлы. Если проверке нужна запись, укажи, что она не выполнена.':'Меняй только то, что нужно для твоего этапа, и проверь результат.',
  others.length?'Остальные этапы выполняют другие агенты. '+JSON.stringify(others):'',
  last?'Заверши единым итогом для пользователя по исходному запросу и результатам всех этапов. Отдели выполненное от непроверенного, перечисли сбои и остаточные риски.':'В конце кратко передай следующему агенту выводы, затронутые файлы, проверки и ограничения.'
 ].filter(Boolean).join('\n')
 const thread=primary&&!plan.fresh?plan.thread:null
 const scoped={...plan,thread,allowLookup:plan.allowLookup&&!lookupBlocked(plan),items:plan.items.filter(i=>primary||!['file','snippet'].includes(i.kind))}
 const sent=materialize(p,t,scoped,text,false,null,{brief,prior})
 return {...sent,access,primary,last}
}
function teamContext(v){
 const step=v.plan.team.steps[v.stepIndex]
 const prior=v.resume?v.t.team.steps.filter(s=>s.state==='done'):[]
 return teamInputs(v.p,v.t,v.plan,v.text,step,prior)
}
function teamNavigate(v,arg){
 if(!contextActive(v)||!v.plan?.team||v.sending)return
 v.stepIndex=arg==null?null:Number(arg)
 v.raw=false
 if(arg!=null&&!v.plan.team.steps[v.stepIndex]?.enabled){v.stepIndex=null;return}
 drawContext(v,true)
}
function beginTeam(t,plan,origin){
 const team=plan.team
 const previous=team.resume?t.team.steps.filter(s=>s.state==='done'):[]
 const steps=teamSteps(team).map(s=>({title:s.title,goal:s.goal,model:s.model,kind:s.kind,effort:s.effort,state:'pending',access:stepAccess(team,s,effective(t))}))
 const first=steps.find(s=>s.kind==='work')||steps[0]
 t.team={readOnly:!!team.readOnly,origin:team.resume?t.team.origin:origin,previous:previous.length,used:0,limit:team.limit,reserve:team.reserve,state:'active',steps:[...previous,...steps]}
 t.last={id:first.model,effort:first.effort,why:(team.automatic?'Авто · ':'')+'Команда · этапов '+steps.length,skills:[],memo:[],preview:true}
 return t.team
}
async function runTeam(p,t,text,plan,job){
 const state=t.team
 const steps=teamSteps(plan.team)
 for(const [j,s] of steps.entries()){
  const entry=state.steps[state.previous+j]
  if(job.cancelling)throw Error('Команда остановлена')
  job.status='Проверяю лимит и доступность модели';job.partial='';job.model=s.model;job.review=false
  render(task()===t)
  const check=await inspectAccount()
  if(job.cancelling)throw Error('Команда остановлена')
  const problem=teamBudgetProblem(state,check)||teamBudgetProblem(state,account)
  if(problem||state.used>=state.limit||!compatibleModels(plan.files).includes(s.model)){
   state.state='paused'
   throw Error(problem||'Лимит запусков достигнут или модель недоступна.')
  }
  const sent=teamInputs(p,t,plan,text,s,state.steps.filter(x=>x.state==='done'))
  if(sent.primary)await validateSnippets(p,t,plan)
  if(job.cancelling)throw Error('Команда остановлена')
  if(!fitsRequest(sent.prompt))throw Error('Сократи материалы команды и повтори этап.')
  if(sent.access!==entry.access)throw Error('Изменились условия доступа. Проверь план.')
  entry.state='active';entry.runId=runKey();entry.chars=characters(sent.prompt)
  state.used++
  t.last.skills=[...new Set([...t.last.skills,...sent.skills])]
  t.last.memo=[...new Set([...t.last.memo,...sent.memo])]
  t.last.chars=(t.last.chars||0)+entry.chars
  t.last.lookup=sent.lookup
  if(sent.primary||!t.last.sources)t.last.sources=sent.sources
  record(t,'Этап '+(state.previous+j+1)+' · '+s.title)
  await persist()
  if(job.cancelling)throw Error('Команда остановлена')
  const latest=teamBudgetProblem(state,account)
  if(latest){
   state.state='paused'
   throw Error(latest)
  }
  await turn(p,t,plan,text,s.kind==='review',{entry,sent})
  entry.state='done'
  entry.message=t.messages.length-1
  job.partial=''
  await persist()
 }
 state.state='done'
}
function finishTeam(t,job){
 const state=t.team
 if(!state)return
 if(job.cancelling||state.state==='paused'){state.state='paused';t.state='paused'}
 else if(t.state==='error')state.state='error'
 for(const s of state.steps)if(s.state==='active')s.state=state.state
}
function teamHistory(m,html){
 if(!m.step||m.final)return html
 return `<details class="stage-output"><summary>${mark(sym(m.model),16)}${esc(m.step)} · ${esc(modelTitle(m.model))}${icon('chevron-down',14)}</summary>${html}</details>`
}
