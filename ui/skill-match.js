// Recommendations are local. Only installed names are eligible for a prompt.
const skillLibrary=new Map(), skillLoads=new Map()
const skillRules=[
 ['payment-retry','Повторные списания','receipt-text',
  'Проверит повтор оплаты после таймаута, одновременную отправку и дубли уведомлений на тестовых данных.',
  text=>/оплат|плат[её]ж|списа[нть]|payment|charg(?:e|ing)/i.test(text)&&/повтор|дубл|дважды|двойн|два раз|тайм.?аут|идемпотент|retry|duplicate|double|timeout|idempoten/i.test(text),['payment-retry']],
 ['db-migration','Миграция базы','database',
  'Проверит на временной базе, как меняется схема и сохраняются ли данные при обновлении.',
  text=>/миграц|мигриру|migrat/i.test(text)&&/таблиц|баз[аеуы]|бд(?!\p{L})|схем|sqlite|postgres|mysql|sql\b|prisma|колонк|данны|database|schema|migration[s]?\//iu.test(text),['database-migrations']],
 ['accessibility','Доступность интерфейса','keyboard',
  'Поможет проверить навигацию с клавиатуры, видимость фокуса и доступные названия элементов.',
  text=>/a11y|wcag|aria-|скринридер|screen reader|accessibility|доступност.{0,30}(?:форм|сайт|интерфейс|элемент|страниц)|клавиатур.{0,18}навигац|навигац.{0,18}клавиатур/i.test(text),['web-accessibility','accessibility']],
 ['code-review','Ревью изменений','git-pull-request',
  'Сопоставит правки с контекстом вызовов и укажет, при каких условиях возможна ошибка.',
  text=>/ревью|\breview\b|проверь (?:изменения|дифф|патч|pull request)/i.test(text)&&!/без (?:код[- ]?)?ревью|не (?:делай|проводи) ревью|(?:no|without) (?:code )?review/i.test(text),['code-review-and-quality','code-review']],
 ['api-contract','Контракт API','workflow',
  'Сверит поля, коды ошибок и совместимость между клиентом и обработчиком.',
  text=>/\bapi\b|openapi|эндпоинт|\bendpoint|контракт.{0,30}(?:клиент|сервис|запрос|ответ|данны|метод)/i.test(text),['api-and-interface-design']],
 ['ui-layout','Адаптивная вёрстка','monitor-smartphone',
  'Проверит узкое окно и длинный текст, чтобы найти источник обрезки и перекрытий.',
  text=>/в[её]рстк|адаптив|макет|перекрыва|съезжа|responsive|layout|overflow|мобильн.{0,15}(?:экран|форм|интерфейс|верс)/i.test(text),['frontend-ui-engineering']],
 ['debug','Диагностика ошибок','activity',
  'Поможет воспроизвести сбой и найти первое расхождение с ожидаемым поведением.',
  text=>/баг|падает|сбой|debug|crash|не работает/i.test(text)||/ошибк|исправ|почин|\bfix\b/i.test(text)&&!/опечат|орфограф|пунктуац|typo/i.test(text),['debugging-and-error-recovery']],
 ['regression','Регрессионные тесты','list-checks',
  'Закрепит исправление проверкой, которая ловит исходную ошибку, и проверит соседний сценарий.',
  text=>/(?:^|[^\p{L}])(?:тест(?!ов(?:ая|ые|ый|ое|ую|ых|ом))|автотест|регресси|tests?\b|regression)/iu.test(text)&&!/без (?:авто)?тест|не (?:добавляй|пиши|запускай) тест|(?:no|without) tests?\b/i.test(text),['test-driven-development']]
].map(([key,title,icon,reason,matches,alternatives])=>({id:'herness-'+key,title,icon,reason,matches,alternatives}))

async function getSkills(p){
 if(!p)return
 const token={}
 skillLoads.set(p.id,token)
 let reply,error=''
 try{reply=await invoke('list_skills',{cwd:p.cwd})}
 catch(e){error=String(e)}
 if(skillLoads.get(p.id)!==token)return
 const entries=Array.isArray(reply?.items)?reply.items:[]
 const items=skillRules.flatMap(rule=>{
  const entry=entries.find(e=>e.id===rule.id)
  return entry?[{...entry,...rule}]:[]
 })
 const names=Array.isArray(reply)?reply:reply?.installed||[]
 catalog[p.id]=names.filter(name=>/^[a-zA-Z0-9_-]+$/.test(name)&&
   (!name.startsWith('herness-')||items.some(s=>s.id===name&&s.status==='installed')))
 skillLibrary.set(p.id,{items,error})
 if(project()===p)refreshSkillSuggestion()
}
const projectCatalog=p=>skillLibrary.get(p.id)?.items||[]
function isContinuation(text){
 const phrase=text.toLowerCase().replace(/[\s.!?,]+/g,' ').trim()
 return ['да','давай','делаем','давай дальше','продолжай','продолжи','сделай','дальше','вперёд','вперед','continue','go ahead'].includes(phrase)
}
function skillTopic(t,text){
 if(!t||!isContinuation(text))return text
 for(let i=t.messages.length-1;i>=0;i--){
  const m=t.messages[i]
  if(m.role==='user'&&!t.outdated?.['user:'+i]&&!isContinuation(m.text))return m.text
 }
 return text
}
const chosenSkills=(p,text,t)=>{
 text=skillTopic(t,text)
 const names=catalog[p.id]||[]
 const used=new Set((p.pinned||[]).filter(n=>names.includes(n)))
 const requested=text.match(/\$[a-zA-Z0-9_-]+/g)||[]
 for(const token of requested)if(names.includes(token.slice(1)))used.add(token.slice(1))
 for(const rule of skillRules){
  if(!rule.matches(text))continue
  const match=[rule.id,...rule.alternatives].find(n=>names.includes(n))
  if(match)used.add(match)
 }
 for(const [pattern,id] of [[/интерфейс|браузер|скриншот|мобильн|визуальн/i,'frontend-ui-engineering'],[/браузер|скриншот/i,'browser-testing-with-devtools'],[/рефактор|refactor/i,'code-simplification']]){
  if(pattern.test(text)&&names.includes(id))used.add(id)
 }
 return [...used].slice(0,5)
}
function suggestedSkills(p,text,t=task()){
 text=skillTopic(t,text)
 const names=catalog[p.id]||[]
 if(!text.trim())return []
 return projectCatalog(p).filter(s=>s.status==='available'&&!p.hiddenSkills?.includes(s.id)&&
  (text.includes('$'+s.id)||s.matches(text)&&!s.alternatives.some(n=>names.includes(n))))
}
function suggestion(p,text,t){
 const first=suggestedSkills(p,text,t)[0]
 if(!first)return ''
 return `<button class="skill-hint" data-do="skill-preview:${first.id}" title="${esc(first.reason)}">
  ${icon('sparkles',16)}<span class="cut">Предлагаю навык <strong>«${esc(first.title)}»</strong></span>
  <span>Посмотреть ${icon('chevron-right',14)}</span></button>`
}
function refreshSkillSuggestion(){
 const node=$('#skill-suggestion')
 if(node)node.innerHTML=suggestion(project(),$('#input')?.value||'')
}
