// Planning stays local. Clause boundaries keep instructions like
// "обнови UI, не меняй API" from creating work for the excluded area.
const teamTopics={
 db:/миграц|мигриру|схем[ауые] (?:базы|данных|бд)|таблиц\p{L}* (?:бд|sql)|\bmigrat\w*|\bschema\b/iu,
 api:/\bapi\b|\b(?:rest|openapi|graphql|backend|endpoint|webhook)s?\b|сервер|бэкенд|бекенд|эндпоинт|вебхук|обработчик[аи]? запрос/iu,
 ui:/\b(?:ui|ux|frontend|layout|css|dashboard)\b|интерфейс|фронт|форм[ауые] (?:заказ|оплат|вход|регистрац)|экран|кнопк|в[её]рстк|макет|страниц|компонент|панел|виджет|визуал/iu,
 tests:/(?:^|[^\p{L}])(?:авто)?тест(?!ов(?:ая|ые|ый|ое|ую|ых|ом))|регресси|\b(?:tests?|testing|regression|pytest|vitest)\b/iu,
 review:/ревью|код[- ]ревью|\breview\b/iu,
 analysis:/анализ|изучи|разберись|диагностик|архитектур|выясни|найди причин|\b(?:investigate|analy[sz]e|architecture)\b/iu
}
const teamNegation=/(?:^|\s)(?:без\s|кроме\s|пропусти|не\s+(?:надо|нуж|треб|буд|запуск|проверя|дела|пиши|добав|измен|меня|трог|затраг|правь|провод|выполня|обновля|передел|создава)|no\b|skip\b|without\b|don['’]t\b|do not\b)/iu
const teamEditVerb=/(?:добав|напиш|пиши|внедри|созда|сдела|исправ|поправ|почин|покр[оы]|расшир|измени|обнови|реализуй|перепиш|\b(?:add|write|implement|fix|create|update|cover|extend)\b)/iu
function teamRequests(text){
 const parts=text.replace(/\n+/g,', ').replace(/\s+/g,' ').replace(/\s+(?=(?:без|кроме|without|не (?:меняя|затрагивая))\s)/giu,', ')
  .split(/([,;]+|[.!?](?=\s|$)|\s\+\s|\s(?:затем|далее|потом|и|а|но|then|also|and|but)\s)/iu)
 const found={},skip=new Set(),other=[]
 let negative=false
 for(let i=0;i<parts.length;i+=2){
  const clause=parts[i].trim()
  if(!clause)continue
  const domains=Object.keys(teamTopics).filter(key=>teamTopics[key].test(clause))
  const startsNew=teamEditVerb.test(clause)||/провер|запуст|оцени|покажи|выполни|run\b|check\b/iu.test(clause)
  negative=teamNegation.test(clause)||(negative&&/^(и|and|\+)$/iu.test(parts[i-1]?.trim())&&!startsNew&&domains.length>0)
  if(negative){for(const key of domains)skip.add(key);continue}
  if(!domains.length)other.push(clause)
  for(const key of domains)(found[key]??=[]).push(clause)
 }
 for(const key of skip)delete found[key]
 return {found,skip,other}
}
function teamModel(role,fallback,files){
 const models=compatibleModels(files)
 return models.find(m=>sym(m)===role)||(models.includes(fallback)?fallback:models[0])||''
}
function buildTeam(p,t,text,plan){
 const topic=skillTopic(t,text)
 const {found,skip,other}=teamRequests(topic)
 const constrained=/(?:только (?:чтение|анализ|разбор|провер|ревью)|без (?:изменений|правок)(?:\s+кода)?(?:[.,;!?]|$)|ничего не меняй|не меняй (?:код|файлы)|read[- ]only|no edits|do not edit)/iu.test(topic)
 const read=constrained||effective(t)==='read'
 const risk=!!found.db||/оплат|плат[её]ж|(?<![а-яё])списан|авторизац|доступ|конкурентн|гонк|payment|authenticat/iu.test(topic)
 const steps=[]
 function add(kind,title,parts,instruction,role,effort='medium'){
  const detail=Array.from([...new Set(parts||[])].join(', ')).slice(0,320).join('')
  const focus=detail?detail[0].toUpperCase()+detail.slice(1)+(/[.!?]$/.test(detail)?' ':'. '):''
  steps.push({kind,title,goal:focus+instruction,model:teamModel(role,plan.id,plan.files),effort,enabled:true})
 }
 const writingTests=!read&&found.tests?.some(s=>teamEditVerb.test(s)&&!/^(?:проверь|запусти|run|check)\s/iu.test(s))
 const domains=['db','api','ui'].filter(k=>found[k])
 const workCount=domains.length+(writingTests?1:0)
 const analysis=!!found.analysis||(!read&&risk&&workCount<2&&!writingTests)
 if(!skip.has('analysis')&&analysis&&(!read||domains.length)){
  add('analysis','Разбор задачи',found.analysis,'Найди точки изменения и ограничения. Передай конкретные файлы и риски без правок.','astra','high')
 }
 if(found.db)add('work','Схема данных',found.db,read?'Разбери совместимость схемы и риск потери данных без изменений.':'Учти существующие данные, совместимость и обратимость миграции.','astra','high')
 if(found.api)add('work','Сервер и API',found.api,read?'Проследи обработку запроса и укажи пограничные случаи без правок.':'Сверь контракт и ошибки. Передай формат ответа и точки вызова.',risk?'astra':'sol',risk?'high':'medium')
 if(found.ui)add('work','Интерфейс',found.ui,read?'Опиши текущие состояния интерфейса и возможные расхождения без изменений.':'Сохрани стиль проекта. Учти загрузку, ошибки и узкое окно.','terra')
 if(!domains.length&&(!writingTests||other.length)){
  const goal=other.length?other:found.analysis||found.tests||found.review
  if(read)add('work','Анализ по запросу',goal,'Ответь по материалам проекта. Приведи подтверждения без изменений файлов.','astra','high')
  else if(/оплат|списан|плат[её]ж|payment/iu.test(topic))add('work','Логика оплаты',goal,'Сверь состояния заказа и операции. Учитывай повторную доставку события.', 'astra','high')
  else add('work','Основная задача',goal,'Выполни запрос в указанном объёме. Зафиксируй результат и открытые вопросы.',risk?'astra':'sol',risk?'high':'medium')
 }
 if(writingTests)add('work','Покрытие тестами',found.tests,'Покрой запрошенный сценарий и пограничный случай в существующем наборе тестов.','sol')
 const verify=found.tests&&!writingTests&&(domains.length||other.length)||!found.tests&&!found.review&&!skip.has('tests')&&!skip.has('review')&&steps.length===1
 if(verify)add('verify',found.tests?'Проверка тестами':'Проверка результата',found.tests,
  'Сверь результат с запросом в режиме чтения. Укажи, что удалось проверить и какие риски остались.','luna')
 if(!skip.has('review')&&(found.review||(!verify&&steps.length<3))){
  add('review','Независимое ревью',found.review,'Сверь результат с исходным запросом. Укажи конкретные проблемы и пропуски с привязкой к файлам.','sol','high')
 }
 if(steps.length===1){
  const checkAnalysis=!skip.has('analysis')
  if(checkAnalysis){
   add('analysis','Уточнение границ',[],'Определи затронутые файлы и ограничения до начала работы.','astra')
   steps.unshift(steps.pop())
  }else add('verify','Сверка с запросом',[],'Сопоставь выполненные пункты с запросом и перечисли расхождения.','luna')
 }
 const result=steps.slice(0,5)
 // Keep work enabled first, then spend the remaining slots on independent checks.
 const order=['work','verify','review','analysis']
 const chosen=new Set([...result].sort((a,b)=>order.indexOf(a.kind)-order.indexOf(b.kind)).slice(0,3))
 for(const step of result)step.enabled=chosen.has(step)
 return {steps:result,limit:3,reserve:10,readOnly:read}
}

const teamEffort={low:'Низкая',medium:'Средняя',high:'Высокая'}
const teamDepths=id=>[...new Set(Object.keys(teamEffort).map(level=>supportedDepth(id,level)))]
const teamDepthLabel=k=>teamEffort[k]||depthTitle(k)
const teamStates={pending:'Ожидает',active:'В работе',done:'Готово',error:'Ошибка',paused:'Пауза'}
function teamOptions(values,selected,label=String){
 return values.map(x=>`<option value="${esc(x)}" ${x===selected?'selected':''}>${esc(label(x))}</option>`).join('')
}
function teamCard(step,index,v){
 const team=v.plan.team
 const active=teamSteps(team)
 step.effort=supportedDepth(step.model,step.effort)
 const access=stepAccess(team,step,v.access)
 const onlyWork=!team.resume&&step.kind==='work'&&step.enabled&&active.filter(s=>s.kind==='work').length===1
 const number=index+1
 const field=key=>`data-team="${key}" data-step="${index}"`
 const disabled=step.enabled?'':'disabled'
 return `<article class="team-step" data-step="${index}" data-kind="${step.kind}">
  <div class="team-step-title">
   <label ${onlyWork?'title="В плане нужен хотя бы один рабочий этап"':''}>
   <input type="checkbox" ${field('enabled')} ${step.enabled?'checked':''} ${onlyWork?'disabled':''}>
   <strong>${number}. ${esc(step.title)}</strong></label>
   ${step.enabled?`<span class="team-access ${access==='full'?'team-full':''}">${icon(access==='read'?'lock':access==='full'?'shield-alert':'folder',13)}${esc(accessLabels[access])}</span>`:'<small>Пропущен</small>'}
   <button data-do="team-context:${index}" ${disabled} aria-label="Контекст этапа ${number}">${icon('layers',14)}Контекст${icon('chevron-right',13)}</button>
  </div>
  <textarea rows="2" maxlength="1200" aria-label="Цель этапа ${number}" ${field('goal')} ${disabled}>${esc(step.goal)}</textarea>
  <div class="team-role">
   <label>${mark(sym(step.model),17)}<select aria-label="Модель этапа ${number}" ${field('model')} ${disabled}>${teamOptions(compatibleModels(v.plan.files),step.model,modelTitle)}</select></label>
   <label>Глубина<select aria-label="Глубина рассуждений этапа ${number}" ${field('effort')} ${disabled}>${teamOptions(teamDepths(step.model),step.effort,teamDepthLabel)}</select></label>
   ${active.at(-1)===step?`<small>${icon('check-check',14)}Итог команды</small>`:''}
  </div>
 </article>`
}
function teamCheck(v){
 const problem=teamProblem(v.plan.team,v.access)
 const warning=v.panel.querySelector('#team-alert')
 warning.hidden=!problem
 warning.textContent=problem
 v.panel.querySelector('[data-do="ctx-send"]').disabled=!!problem||!!v.sending
}
function drawTeam(v){
 const team=v.plan.team,remaining=teamRemaining(account)
 const count=teamSteps(team).length
 const scroll=v.panel.querySelector('.team-list')?.scrollTop||0
 const focus=document.activeElement
 const ref=focus.dataset.team?`[data-team="${focus.dataset.team}"][data-step="${focus.dataset.step}"]`:
  ['team-limit','team-reserve'].includes(focus.id)?'#'+focus.id:null
 v.panel.innerHTML=`<div id="team-editor">
  <div class="team-overview">
   <div class="ctx-meta">${esc(v.p.name)} <span>·</span> ${esc(v.t.id)} <span>·</span> Этапы идут по очереди</div>
   <p class="ctx-summary">${esc(v.text)}${fileReceipt(v.plan.files)}</p>${attachmentWarning(v.plan.files)}
   <div class="team-settings">
    <label>Максимум запусков <select id="team-limit">${teamOptions([1,2,3,4,5],team.limit)}</select></label>
    <label>Резерв <select id="team-reserve" aria-label="Оставить от лимита подписки">${teamOptions([0,5,10,20,30,50],team.reserve,x=>x+'%')}</select></label>
    <small>${icon('gauge',15)}${remaining==null?'Лимит неизвестен':'Доступно '+number(remaining)+'%'}</small>
   </div>
  </div>
  <div class="team-list">${team.steps.map((step,i)=>teamCard(step,i,v)).join('')}</div>
  <div id="team-alert" class="ctx-warning" role="status" hidden></div>
  <div class="ctx-footer">
   <small title="Резерв проверяется перед этапом. Один запуск может израсходовать больше оставшегося запаса.">Этапов в плане <b>${count} из ${team.steps.length}</b></small>
   <button class="plain" data-do="ctx-back">Назад</button>
   <button class="primary" data-do="ctx-send">${icon('play',15)}${projectBusy(v.p)||queued(v.p).length?'Поставить в очередь':'Запустить команду'}</button>
  </div>
 </div>`
 teamCheck(v)
 v.panel.querySelector('.team-list').scrollTop=scroll
 if(ref)v.panel.querySelector(ref)?.focus({preventScroll:true})
}
function updateTeam(e){
 const v=contextView,field=e.target
 if(!field.closest('#team-editor')||!contextActive(v)||v.sending||!v.panel.contains(field))return
 const key=field.dataset.team,team=v.plan.team
 if((key==='goal')!==(e.type==='input'))return
 if(field.id==='team-limit')team.limit=Number(field.value)
 else if(field.id==='team-reserve')team.reserve=Number(field.value)
 else{
  const step=team.steps[field.dataset.step]
  if(!step||!['enabled','goal','model','effort'].includes(key))return
  step[key]=key==='enabled'?field.checked:field.value
  if(key==='goal'){teamCheck(v);return}
 }
 drawTeam(v)
}
document.addEventListener('input',updateTeam)
document.addEventListener('change',updateTeam)

const checkWarningText='Последняя команда проверки завершилась с ошибкой.'
function teamStatus(step){
 if(step.checkWarning)return `<span class="team-status error" title="${checkWarningText}">${icon('circle-x',16)}Ошибка</span>`
 const symbol={done:'circle-check',active:'loader-circle',paused:'circle-pause',error:'circle-x',pending:'circle-dashed'}
 return `<span class="team-status ${esc(step.state)}">${icon(symbol[step.state]||'circle-dashed',16)}${esc(teamStates[step.state]||teamStates.pending)}</span>`
}
function teamProgress(t){
 const {steps}=t.team
 const done=steps.filter(s=>s.state==='done').length
 return `<section class="team-progress" aria-label="Выполнение плана">
  <div class="team-tracks">${steps.map(s=>`<span class="${s.checkWarning?'error':esc(s.state)}"></span>`).join('')}</div>
  ${steps.map((s,i)=>`<button data-do="team-results:${i}" class="team-line ${s.state==='active'?'current':''}">
   ${mark(sym(s.model),19)}<span class="cut"><strong class="cut">${esc(s.title)}</strong><small>${esc(modelTitle(s.model))}</small></span>${teamStatus(s)}</button>`).join('')}
  <button data-do="team-results" class="team-compare">Сверить результаты <span>${done} из ${steps.length}</span>${icon('chevron-right',14)}</button>
 </section>`
}
function teamAction(cmd,arg){
 const t=task(),team=t?.team
 if(cmd!=='team-results'||!team?.steps?.length)return
 const steps=team.steps
 const used=team.used??steps.filter(s=>s.state!=='pending').length
 popup('Этапы команды · '+t.id,`<div id="team-results">
  <div class="team-result-head"><span>Запуски <b>${number(used)} из ${number(team.limit)}</b></span>
   <span>Резерв <b>${number(team.reserve)}%</b></span>
   ${team.state==='active'?'<button data-do="team-results">'+icon('refresh-cw',14)+'Обновить</button>':''}</div>
  ${steps.map((s,i)=>{
   const answer=Number.isInteger(s.message)?t.messages[s.message]:null
   return `<details ${arg==null||Number(arg)===i?'open':''}>
    <summary>${icon('chevron-right',15)}<strong>${i+1}. ${esc(s.title)}</strong>${teamStatus(s)}</summary>
    <div class="team-data">${mark(sym(s.model),16)}${esc([modelTitle(s.model),teamDepthLabel(s.effort),accessLabels[s.access],s.tokens?number(s.tokens)+' ток.':''].filter(Boolean).join(' · '))}</div>
    <p>${esc(s.goal)}</p>
    ${s.checkWarning?`<p class="ctx-warning">${checkWarningText}</p>`:''}
    ${answer?.role==='assistant'?`<div class="team-answer">${esc(answer.text)}</div>`:''}
   </details>`
  }).join('')}
  ${t.error?`<p class="ctx-warning">${esc(t.error)}</p>`:''}
 </div>`,true)
}
