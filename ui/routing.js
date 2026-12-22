// Compare the current Codex catalogue locally. No planning turn, model-name
// mapping or quota prediction is used in Auto. Unknown models remain eligible.
const capacityUntil=new Map()
const modelInfo=id=>account.modelInfo?.find(m=>m.id===id)
const hasImages=files=>!!files?.some(f=>f.kind==='image')
function compatibleModels(files,computer=false){
 const images=computer||hasImages(files)
 return (account.models||[]).filter(id=>{
  const inputs=modelInfo(id)?.inputModalities
  return !Array.isArray(inputs)||inputs.includes('text')&&(!images||inputs.includes('image'))
 })
}
const depthOrder=['none','minimal','low','medium','high','xhigh','max','ultra','persistent']
function supportedDepth(id,wanted){
 const m=modelInfo(id),options=m?.supportedReasoningEfforts
 if(!options?.length||options.includes(wanted))return wanted
 const rank=depthOrder
 const distance=x=>rank.includes(x)?Math.abs(rank.indexOf(x)-rank.indexOf(wanted)):100
 return [...options].sort((a,b)=>distance(a)-distance(b)||(a===m.defaultReasoningEffort?-1:b===m.defaultReasoningEffort?1:0))[0]
}
const depthNames={none:'без рассуждений',minimal:'минимальная',low:'низкая',medium:'средняя',high:'высокая',xhigh:'очень высокая',max:'максимальная',ultra:'ультра',persistent:'длительная'}
const depthTitle=level=>Object.hasOwn(depthNames,level)?depthNames[level]:level

// Only bounded, single factual lookups. A short change request or continuation
// can be high-stakes, so length alone is never a reason to lower effort.
function shortLookup(text){
 const q=text.trim().replace(/[\s?.!]+$/,'')
 return q.length<120&&!/[,;:!?]|\n|\s(?:и|затем|потом|или|and|then)\s/i.test(q)&&
  /^(?:а )?(?:привет$|здравствуй(?:те)?$|спасибо$|где (?:находится|хранится|лежит|задан[оа]?|определ[её]н[оа]?|объявлен[оа]?) |как называется |в как(?:ом|ой) (?:файле|функции|папке|классе|модуле) |какой (?:у него |у неё |у нее )?тип(?: |$)|кто читает |where is |what is the (?:name|type) of )/i.test(q)
}
// Advice about a complex change is not a request for multiple workers.
// Apply this constraint to independent reviews as well as automatic teams.
function oneAutoWorker(text){
 const q=text.trim().replace(/\s+/g,' ')
 if(/(?:^|[^\p{L}])(?:один агент|одним агентом|в одиночку|без делегирования|не делегируй|(?:без|никаких|не запускай|не подключай) (?:(?:других|отдельных|дополнительных) )?(?:агентов|субагентов|команды)|(?:single|one)[ -]agent\b|(?:no|without|do not use) (?:(?:additional|other) )?(?:agents|delegation|subagents)\b)/iu.test(q))return true
 if(/без (?:написания кода|реализации)|только (?:план|консультация)|\b(?:plan only|no implementation)\b/iu.test(q))return true
 const advice=/^(?:подскажи|объясни|расскажи|как (?:мне |лучше )?(?:создать|реализовать|сделать|написать|добавить|исправить|изменить|построить)|how (?:to|do i|can i|would i)\b|explain how\b)/iu.test(q)
 return advice&&!/(?:[.;!?]\s*|(?:затем|потом|и|then) )(?:реализуй|создай|исправь|добавь|сделай|напиши|измени|implement|fix|create|build|add)(?:\s|$)/iu.test(q)
}
function autoNeeds(text,t,files,computer=false){
 const previous=skillTopic(t,text)
 const topic=previous===text?text:previous+'\n'+text
 const brief=/опечатк|переимен|кратк|список|примеры?|документаци|коротко|форматир|локализац|переведи|typo|rename|formatting|summari[sz]e|translate|quick fix/i.test(topic)
 // A copy edit applies only to its own clause. Preserve the subject of
 // coordinated verbs, e.g. «найди и исправь двойное списание».
 const risk=/(?:архитектур|миграц|мигриру|оплат|плат[её]ж|(?<![\p{L}\p{N}])списани|конкурентн|авторизаци|аутентификац|права доступа|удалени[ея] данных|потер[ия] данных|регресси|гонк[аиу]|дедлок|транзакц|cross.service|payment|race condition|deadlock|authentication|migration|architecture)/iu
 const edit=/(?:исправ|почин|измени|внедри|реализуй|добавь|перепиш|передел|устрани|мигрируй|обнови|рефактор|разработай|перенеси|создай|сделай|выполни|проведи|внеси|implement|fix\b|refactor|migrate|rewrite|modify|update|create|perform)/i
 const clauses=topic.split(/[,;.!?\n]+|\s+(?:и|затем|но|а|потом|and|then|but)\s+/iu)
 const important=clauses.filter(c=>!/(?:опечатк|исправь (?:только )?(?:текст|подпись|название)|\btypo\b)/i.test(c)||/(?:двойн|повторн|дубл|дважды|double|duplicate)/i.test(c))
 const highRisk=important.some(c=>risk.test(c))
 const changes=important.some(c=>edit.test(c))
 const readOnly=effective(t)==='read'||/без (?:проверки|ревью|изменений|правок)|не (?:меняй|исправляй|редактируй|трогай)|только (?:анализ|чтение)|read.only|no (edits|changes|review)|do not (modify|edit)/i.test(topic)
 const image=hasImages(files)
 const visual=computer||image||/нарисуй|сгенерируй.{0,30}(?:изображ|картин|иллюстрац|фото)|generate.{0,30}image|скриншот|браузер|в[её]рстк|макет|визуальн|интерфейс|дизайн|съезжа|адаптив|screenshot|visual|\b(ui|ux|css|layout|frontend)\b/i.test(topic)
 const volume=topic.length+files.reduce((sum,f)=>sum+(f.text?.length||0),0)
 const complex=highRisk||volume>10000||/нескольк.{1,14}сервис|расслед|найди (?:корневую )?причину|глубокий анализ|распредел[её]нн|пошаговый план|оптимизируй|refactor across|root cause|distributed/i.test(topic)
 const lookup=!visual&&!changes&&!files.length&&shortLookup(text)
 const simple=!complex&&!image&&!computer&&(brief||lookup)&&volume<3000
 const left=teamRemaining(account)
 const conserve=left!=null&&left<=20
 const solo=oneAutoWorker(topic)
 const review=highRisk&&changes&&!readOnly&&!solo
 const base=complex?'high':simple||conserve&&!visual?'low':'medium'
 const why=[highRisk?'Повышенный риск':complex?'Сложный разбор':simple?'Короткая задача':!visual?'Разработка':'',
  computer?'Управление компьютером':image?'Есть изображение':visual?'Визуальная задача':'',previous!==text?'Продолжение задачи':'',
  conserve?'Остаток '+number(left)+'%':'',review?'Отдельное ревью':''].filter(Boolean)
 return {complex,simple,visual,conserve,review,solo,base,why}
}

function autoScore(id,n){
 const m=modelInfo(id)
 if(!m)return 0
 const about=[m.modelSpecialty,m.description].filter(Boolean).join(' ')
 const capable=/most capable|flagship|reasoning|complex|advanced|hardest|difficult|deep research|professional|сложн|рассуждени/i.test(about)
 const coding=/cod(e|ing)|software|developer|программ|код/i.test(about)
 const visual=/visual|vision|computer use|screenshot|front.end|image understanding|визуальн|изображени/i.test(about)
 const fast=/fast|quick|speed|low.latency|быстр/i.test(about)
 const efficient=/efficien|affordable|econom|cost.effect|low.cost|cheap|lightweight|эконом|деш[её]в/i.test(about)
 const easy=/simpler?|easier|small tasks|lightweight|просты/i.test(about)
 const legacy=/previous generation|legacy|deprecated|устаревш/i.test(about)
 const fit=supportedDepth(id,n.base)===n.base
 let score=(m.isDefault?4:0)-(legacy?12:0)+(fit?3:-3)
 if(n.complex)score+=(capable?15:0)+(coding?3:0)-(easy?9:0)
 else if(n.simple)score+=(easy?12:0)+(efficient?5:0)+(fast?4:0)
 else if(!n.visual)score+=(coding?10:0)+(fast?3:0)-(easy?3:0)
 if(n.visual)score+=visual?(n.complex?8:18):0
 if(n.conserve&&!n.complex)score+=(efficient?6:0)+(fast?2:0)
 return score
}

function selectRoute(text,t,mode,files=[],computer=false){
 if(mode==='direct')return directRoute(project(),files,computer)
 const compatible=compatibleModels(files,computer)
 if(computer&&!compatible.length)throw Error('Для управления нужна модель с поддержкой изображений.')
 if(!compatible.length)throw Error(hasImages(files)?'Среди доступных моделей нет поддержки изображений. Удали изображение или обнови подключение.':'Codex не вернул подходящую модель. Обнови подключение.')
 const n=autoNeeds(text,t,files,computer)
 const available=compatible.filter(id=>!(capacityUntil.get(id)>Date.now()))
 const list=available.length?available:compatible
 const best=(candidates,needs)=>[...candidates].sort((a,b)=>autoScore(b,needs)-autoScore(a,needs))[0]
 if(mode==='auto'){
  const id=best(list,n),effort=supportedDepth(id,n.base)
  const others=list.filter(m=>m!==id)
  const reviewer=n.review?best(others.length?others:[id],{...n,complex:true,base:'high'}):null
  if(available.length&&available.length<compatible.length)n.why.push('Учтена перегрузка модели')
  if(!available.length)n.why.push('Недавно была перегрузка')
  const team=autoTeam(text,t,files,computer,n,list,id,reviewer)
  if(team)return {id,why:team.steps.length+' агента · '+team.steps.map(s=>s.title).join(' → '),effort,reviewer:null,team}
  return {id,why:n.why.join(' · '),effort,reviewer}
 }
 // Preserve the explicit economy, review and team modes.
 const first=(...ids)=>ids.find(id=>list.includes(id))||best(list,n)
 const id=mode==='deep'?first(modelIds.astra,modelIds.sol):first(n.simple?modelIds.luna:modelIds.sol,modelIds.sol,modelIds.astra,modelIds.luna)
 const effort=supportedDepth(id,mode==='eco'?'low':mode==='deep'?'high':'medium')
 const reviewer=mode==='deep'?first(modelIds.sol,modelIds.astra,id):null
 const why=mode==='deep'?'Запрошен отдельный проход ревьюера':mode==='eco'?'Один исполнитель с небольшой глубиной рассуждений':'План команды'
 return {id,why,effort,reviewer}
}
function autoSuggestion(onPlan){
 if(!computerChosen()&&!draftFiles(activeId()).length&&!project()?.previewContext&&localPicture(task(),draftRequest(activeId())))return '<span class="auto-pick">'+icon('image',15)+'<b>Открыть из истории</b><span>Без запроса к Codex</span></span>'
 if(!project()||account.auth!=='chatgpt'||!account.models?.length)return ''
 const key=activeId(),files=draftFiles(key),text=draftRequest(key)
 if(!text&&!files.length)return ''
 try{
  const plan=selectRoute(text,task(),'auto',files,computerChosen())
  onPlan?.(plan)
  const {id,why,effort,reviewer}=plan
  if(plan.team)return '<span class="auto-pick">'+icon('workflow',15)+'<b>Авто · '+plan.team.steps.length+' агента</b><span>'+esc(plan.team.steps.map(s=>s.title).join(' → '))+'</span><small>Проверить план</small></span>'
  const detail='Глубина · '+depthTitle(effort)+(reviewer?' · Ревью · '+modelTitle(reviewer):'')
  return `<span class="auto-pick">${mark(sym(id),15)}<b>${esc(modelTitle(id))}</b><span>${esc(why)}</span><small>${esc(detail)}</small></span>`
 }catch(e){return '<span class="auto-warning">'+esc(e.message)+'</span>'}
}
function refreshAuto(){
 const el=$('#auto-route')
 if(!el)return
 let pending
 const html=db.mode==='auto'&&!live.has(activeId())?autoSuggestion(plan=>{pending=plan}):''
 el.dataset.do=pending?.team?'context':db.mode==='direct'?'modeSet:direct':'mode'
 const graph=$('#route-graph')
 if(graph){
  const key=pending?pending.id+'|'+(pending.reviewer||'')+'|'+(pending.team?.steps.map(s=>s.title).join('|')||''):''
  if((graph.dataset.preview||'')!==key){
   graph.dataset.preview=key
   graph.innerHTML=pending?routeGraph(pending,'',true):routeGraph(task()?.last,task()?.state)
   const activity=graph.parentElement.querySelector('.activity')
   if(activity)activity.hidden=!!pending
  }
 }
 const manual=db.mode==='direct'&&project()&&!live.has(activeId())&&account.auth==='chatgpt'
 el.hidden=!html&&!manual
 el.innerHTML=manual?'<span class="auto-pick">'+icon('terminal',15)+'<b>'+esc(modelTitle(project().direct?.id))+'</b><span>'+esc(depthTitle(project().direct?.effort)||'')+' · Без оркестратора</span></span>':html
}
function markCapacity(model){
 if(model)capacityUntil.set(model,Date.now()+5*60000)
}
function noteCapacity(model,e){
 if(/модель.{0,30}перегружена|model is at capacity/i.test(String(e)))markCapacity(model)
}
function draftRequest(key){
 const text=drafts.get(key)?.trim()
 if(text)return text
 const files=draftFiles(key)
 if(files.length)return 'Изучи вложения и кратко опиши, что в них важно.'
 return ''
}
function fileLabels(files){
 return files?.map(({name,kind})=>({name,kind}))
}
function fileReceipt(files){
 return files?.length?' <span class="sent-files">'+files.map(f=>'<span>'+icon(f.kind==='image'?'image':'file-text',13)+esc(f.name)+'</span>').join('')+'</span>':''
}
function attachmentWarning(files){
 if(files?.some(f=>f.kind==='text'&&(/(^\.env($|\.)|\.pem$|^id_rsa)/i.test(f.name)||/(-----BEGIN [^\n]*PRIVATE KEY|(?:password|passwd|secret|access[_-]?token|api[_-]?key|пароль)\s*[:=]\s*\S|Bearer\s+[a-z0-9._-]{12,})/i.test(f.text))))
  return '<p class="ctx-warning" role="alert">Во вложении могут быть секреты. Проверь текст запроса и удали чувствительные данные перед отправкой в Codex.</p>'
 return ''
}
