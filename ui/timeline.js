// An open search only polls while this project's index is being built.
function modelStatus(v,el,rev,s){
 clearTimeout(modelTimer)
 const status=$('#semantic-status')
 if(!status||!s)return
 const busy=s.state==='building'
 status.className=s.state
 status.textContent=s.state==='error'?'MiniLM недоступна':busy?'Индексация · '+number(s.indexed)+' / '+number(s.total):'MiniLM · локально'
 if(!busy)return
 const active=()=>v===memView&&rev===v.rev&&el.isConnected&&modal.open
 modelTimer=setTimeout(async()=>{
  if(!active())return
  const next=await invoke('semantic_status',{cwd:v.p.cwd}).catch(()=>null)
  if(!next||!active())return
  if(next.state==='building')modelStatus(v,el,rev,next)
  else if(next.state==='error'||(v.q&&v.mode!=='words'&&!el.querySelector('.mem-list')?.scrollTop))searchMemory()
  else modelStatus(v,el,rev,next)
 },1200)
}

// Match explicit changes against older outcomes. These are review hints only.
// Distinct code identifiers carry more weight than shared prose.
function suggestReplacements(rows){
 const changes=new Map()
 for(const h of rows){
  if(h.outdated||h.kind!=='assistant')continue
  const terms=new Map()
  for(const word of (h.excerpt+' '+h.title).match(/[\p{L}_][\p{L}\d_.-]{3,}/gu)||[]){
   const key=word.toLowerCase().replace(/[.-]+$/,'')
   if(/^(теперь|вместо|стали|больше|через|можно|нужно|используем|использовать|проверил|добавил|заменили|только|после|когда|также|будет|новый|старый|перед|этого|этой|чтобы|instead|changed|with|from|replaced|have|this)$/.test(key))continue
   terms.set(key,/[a-z][A-Z]|[_.]\w|\d/.test(word)?2:1)
  }
  const scores=new Map()
  for(const [key,weight] of terms){
   const later=changes.get(key)
   if(later)scores.set(later,(scores.get(later)||0)+weight)
  }
  let best=1
  for(const [later,score] of scores)if(score>best){best=score;h.suggestion=later.task}
  if(/вместо|заменил|заменён|заменен|перешли|отказались|больше не|устарел|теперь|deprecated|no longer|replaced|instead of/i.test(h.excerpt)){
   for(const key of terms.keys())if(!changes.has(key))changes.set(key,h)
  }
 }
}
async function loadTimeline(v,el,rev,more){
 const offset=more?v.timeline.next:0
 const page=await invoke('project_timeline',{cwd:v.p.cwd,offset})
 if(v!==memView||v.rev!==rev||!el.isConnected||!modal.open)return
 const top=offset?el.querySelector('.mem-list')?.scrollTop:0
 if(offset)page.items=[...v.timeline.items,...page.items]
 v.timeline=page
 suggestReplacements(page.items)
 drawTimeline(v,el,top)
}
function drawTimeline(v,el,top=0){
 const {items,outdated,total,next}=v.timeline
 const old=v.filter==='outdated'
 const hits=old?outdated:items
 v.data.hits=hits
 const buttons=[['all','Все события',total],['outdated','Устарели',outdated.length]]
 el.innerHTML=`<div class="mem-row timeline-head"><div class="seg">${buttons.map(([k,label,n])=>`<button data-do="mem-filter:${k}" aria-pressed="${k===v.filter}">${label} · ${number(n)}</button>`).join('')}</div>
 <small>${old?'Исключены из поиска':'Сначала новые'}</small></div>
 <div class="mem-list timeline-list">${hits.map(timelineRow).join('')||emptyMemory(old?'Здесь можно вернуть устаревшие записи в поиск.':'Здесь появятся ответы, результаты проверок и связанные с ними запросы.')}
 ${next&&!old?'<button class="plain" data-do="mem-more">Показать ещё</button>':''}</div>`
 el.querySelector('.mem-list').scrollTop=top
}
function timelineRow(h,i){
 const old=h.outdated
 const badge=old?('Устарело'+(old.by?' · заменено в '+esc(old.by):'')):h.suggestion?'Сверить с '+esc(h.suggestion):''
 const events=h.observations||[]
 const time=memView.filter==='outdated'&&old?.at?new Date(old.at).toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'}):h.time
 return `<article class="timeline-row${old?' outdated':''}">
 <button data-do="mem-detail:${i}">
 <small>${[time,h.task,types[h.kind]].filter(Boolean).map(esc).join(' · ')}${badge?'<span class="mem-badge caution">'+badge+'</span>':''}</small>
 <strong>${esc(h.title)}</strong>
 ${h.question&&h.question!==h.title?`<span class="timeline-question">${esc(h.question)}</span>`:''}
 <span class="timeline-answer">${esc(h.excerpt)}</span></button>
 ${events.length?`<details><summary>${icon('activity',14)} Действия · ${events.length}</summary>${events.map(o=>`<p>${esc(o.time)} · ${esc(o.text)}</p>`).join('')}</details>`:''}</article>`
}
function staleControl(marker,suggestion){
 const by=marker?.by||suggestion
 const replacement=by&&memView.p.tasks.find(t=>t.id===by&&!t.private&&!t.portable)
 const label=marker?'Устарело · исключено из подбора':suggestion?'Возможно, решение изменилось':'Учитывается в памяти проекта'
 return `<div class="mem-row stale-control"><small>${label}${replacement?`<button data-do="task:${esc(replacement.id)}">${esc(replacement.id+' · '+replacement.title)} ${icon('arrow-up-right',13)}</button>`:''}</small>
 <button class="plain" data-do="${marker?'mem-restore':'mem-stale'}">${icon(marker?'rotate-ccw':'archive',15)}${marker?'Вернуть в память':'Устарело'}</button></div>`
}
function confirmStale(v){
 const options=v.p.tasks.filter(t=>!t.private&&!t.portable).map(t=>`<option value="${esc(t.id)}" ${t.id===v.detail.suggestion?'selected':''}>${esc(t.id+' · '+t.title)}</option>`)
 popup('Пометить запись устаревшей?',
 paragraph('Оригинал останется в проекте. Поиск и автоподбор перестанут предлагать эту запись. Вернуть её можно в хронологии.')+
 `<label class="portable-field">Где принято новое решение?<select id="mem-replacement"><option value="">Не указывать</option>${options.join('')}</select></label>`+
 paragraph('Открытая сессия Codex может помнить предыдущий ответ. Для нового контекста выбери «Начать чистую сессию».')+
 actions('mem-confirm-stale','Исключить из подбора','mem-cancel-stale','Отмена'))
}
async function timelineAction(v,cmd,arg){
 if(cmd==='mem-filter'){
  v.filter=arg
  return drawTimeline(v,$('#memory-results'))
 }
 const h=v.detail,p=v.p
 if(!h)return
 if(cmd==='mem-cancel-stale')return memoryDetail(h)
 if(cmd==='mem-stale')return confirmStale(v)
 if(!['mem-restore','mem-confirm-stale'].includes(cmd))return
 const task=h.kind==='note'?null:p.tasks.find(t=>t.id===h.task)
 if(task?.private||task?.portable)return openMemory()
 const target=h.kind==='note'?p.memo[h.index]:task&&(task.outdated??={})
 if(!target)return openMemory()
 const key=h.kind==='note'?'outdated':h.kind+':'+h.index
 const prev=target[key]
 if(cmd==='mem-confirm-stale')target[key]={by:$('#mem-replacement').value,at:Date.now()}
 else delete target[key]
 try{await persist()}catch(e){
  if(prev)target[key]=prev
  else delete target[key]
  throw e
 }
 if(v!==memView||p!==project()||!modal.open)return
 render()
 openMemory(v.tab,v.q,v.mode,v.filter)
}
