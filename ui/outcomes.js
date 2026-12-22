// Outcomes reuse the original message's identity, privacy and context budget.
function outcomeExcerpt(hit,limit,query,recent){
 const o=hit.outcome, excerpt=hit.excerpt||''
 if(!o||o.task!==hit.task||o.kind!==hit.kind||o.index!==hit.index)return excerpt.slice(0,limit)
 const score=d=>overlaps(query,d.text+' '+d.reason)*2+(d.reason?1:0)
 const decision=o.decisions?.reduce((best,d)=>!best||score(d)>score(best)?d:best,null)
 const clip=(s,n)=>s.length<=n?s:s.slice(0,n-1).replace(/[\uD800-\uDBFF]$/,'')+'…'
 const reason=decision?.reason
 const lines=[]
 if(decision)lines.push(clip(decision.text,Math.floor(limit*.44)))
 if(reason)lines.push('Причина · '+clip(reason,Math.floor(limit*.38)))
 if(!decision&&o.reasons?.length)lines.push('Причина из ответа · '+clip(o.reasons[0],Math.floor(limit*.4)))
 if(!lines.length)return clip(recent?o.summary||excerpt:excerpt||o.summary||'',limit)
 const remaining=limit-lines.join('\n').length-1
 if(remaining>50&&excerpt&&!lines.some(s=>s.includes(excerpt)||excerpt.startsWith(s)))lines.push(clip(excerpt,remaining))
 return lines.join('\n').slice(0,limit)
}
function outcomeFilters(active){
 const filters=[['all','Все'],['decisions','Решения'],['files','Файлы'],['tests','Проверки'],['failed','С ошибками']]
 return `<div class="mem-row outcome-controls"><div class="seg">${filters.map(([id,name])=>`<button data-do="mem-outcomes-filter:${id}" aria-pressed="${id===active}">${name}</button>`).join('')}</div>
 <small id="outcome-count" role="status"></small></div>`
}
function outcomeChecks(o){
 const tests=o.tests||[]
 const direct=tests.filter(t=>t.direct)
 const failures=direct.filter(t=>t.exit!==0)
 if(failures.length)return `<span class="outcome-check failed">${icon('circle-x',14)}${failures.length===1?'Проверка · код '+esc(failures[0].exit):'Ненулевой код · '+failures.length}</span>`
 if(direct.length)return `<span class="outcome-check">${icon('circle-check',14)}${direct.length===1?'Проверка · код 0':'Проверки · '+direct.length+' с кодом 0'}</span>`
 if(tests.length)return `<span>${icon('terminal',14)}Команды · ${tests.length}</span>`
 if(o.reported?.length)return `<span>${icon('message-square',13)}По словам агента</span>`
 return ''
}
function outcomeRow(o,i){
 const decision=o.decisions?.[0],file=o.files?.find(f=>memView.q&&f.toLowerCase().includes(memView.q.toLowerCase()))
 const tags=[decision?`<span>${icon('lightbulb',14)}Решения · ${o.decisions.length}</span>`:'',
  o.files?.length?`<span>${icon('file-diff',14)}Файлы · ${o.files.length}</span>`:'',outcomeChecks(o)].join('')
 const line=file||(memView.filter==='decisions'&&decision?.text)||o.summary||decision?.text||o.reported?.[0]||''
 return `<button class="outcome-row" data-do="mem-outcome:${i}">
 <small>${[o.task,o.imported?'Импорт':types[o.kind],o.time].filter(Boolean).map(esc).join(' · ')}</small>
 <strong>${highlight(o.title||o.task,memView.q)}</strong>
 ${line?`<span class="outcome-snippet">${highlight(line,memView.q)}</span>`:''}
 ${tags?`<span class="outcome-tags">${tags}</span>`:''}
 ${icon('chevron-right',16)}</button>`
}
async function loadOutcomes(v,el,rev,more){
 const offset=more?v.data.next||0:0
 const page=await invoke('project_outcomes',{cwd:v.p.cwd,query:v.q,filter:v.filter,offset})
 if(v!==memView||v.rev!==rev||!el.isConnected||!modal.open)return
 const top=offset?el.querySelector('.mem-list')?.scrollTop||0:0
 if(offset)page.items=[...v.data.items,...page.items]
 v.data=page
 $('#outcome-count').textContent='Найдено · '+number(page.count)
 const none=v.q||v.filter!=='all'?'Совпадений нет. Измени запрос или выбери другой фильтр.':'После ответа агента здесь появятся итоги работы и проверок со ссылкой на оригинал.'
 el.innerHTML=`<div class="mem-list outcome-list">${page.items.map(outcomeRow).join('')||emptyMemory(none)}${page.next?'<button class="plain" data-do="mem-more">Показать ещё</button>':''}</div>`
 el.querySelector('.mem-list').scrollTop=top
}
function outcomeDetail(o){
 const v=memView,t=v.p.tasks.find(t=>t.id===o.task)
 if(!t||t.private||t.portable||t.outdated?.[o.kind+':'+o.index])return openMemory('outcomes',v.q,'hybrid',v.filter)
 v.card=o
 const show=s=>highlight(s,v.q)
 const section=(name,body)=>body?`<section class="outcome-section"><h4>${name}</h4>${body}</section>`:''
 const decisions=o.decisions.map(d=>`<div class="outcome-decision"><p>${show(d.text)}</p>${d.reason?`<p><b>Почему</b> ${show(d.reason)}</p>`:''}</div>`).join('')
 const reasons=o.reasons.filter(r=>!o.decisions.some(d=>d.reason===r)).map(r=>`<p>${show(r)}</p>`).join('')
 const files=o.files.map((file,i)=>`<button class="outcome-file" data-do="mem-file:${i}" title="Найти файл в Graphify">${icon('file-code',15)}<span>${show(file)}</span>${icon('network',14)}</button>`).join('')
 const tests=o.tests.map(test=>`<div class="outcome-test"><code>${show(test.runner)}</code>
 ${test.direct?`<span class="outcome-check ${test.exit===0?'':'failed'}">${icon(test.exit===0?'circle-check':'circle-x',14)}код ${esc(test.exit)}</span>`:`<small>Общий код команды · ${esc(test.exit)}</small>`}</div>`).join('')
 const notes=o.reported.map(r=>`<p>${show(r)}</p>`).join('')
 const info=[types[o.kind],o.time,o.imported?'Импорт Codex':o.model?modelTitle(o.model):''].filter(Boolean).map(esc).join(' · ')
 popup('Итог · '+o.task,`<div class="mem-row outcome-heading"><button class="plain" data-do="mem-back">${icon('arrow-left',14)}Все итоги</button><small>${info}</small></div>
 <div class="outcome-body">
 <h3>${show(o.title||o.task)}</h3>
 ${o.summary?`<p class="outcome-summary">${show(o.summary)}</p>`:''}
 ${section(o.decisions.length>1?'Решения':'Решение',decisions)}
 ${section('Причины из ответа',reasons)}
 ${section('Изменённые файлы · '+o.files.length,files)}
 ${section('Запуски проверок',tests+(o.tests.some(test=>!test.direct)?'<small>Общий код относится ко всей команде. Результат отдельного теста неизвестен.</small>':''))}
 ${section('Проверки по словам агента',notes)}
 ${!notes&&!tests?'<p class="mem-note">Сведений о проверках нет.</p>':''}
 ${o.question?section('Исходный запрос',`<p>${show(o.question)}</p>`):''}
 </div>
 <div class="mem-footer"><button class="plain" data-do="task:${esc(t.id)}">Открыть задачу</button>${action('mem-original','Открыть оригинал')}</div>`,true)
 modal.classList.add('memory-modal','outcome-detail')
}
