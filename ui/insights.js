// Counts are derived from finished messages. Thread totals are cumulative,
// so summing the snapshots reported for each request would double count.
function openInsights(){
 const models=new Map()
 let seen=0,total=0
 const rows=db.projects.map(p=>{
  const row={name:p.name,tasks:p.tasks.length,done:0,waiting:0,turns:0,tokens:0,known:0,errors:0}
  for(const t of p.tasks){
   if(t.state==='done'&&!checkFailed(t))row.done++
   if(t.state==='error'||checkFailed(t))row.errors++
   if(t.state==='waiting')row.waiting++
   for(const m of t.messages){
    if(m.role!=='assistant'||!m.model||!m.runId)continue
    row.turns++
    const model=models.get(m.model)||{name:modelTitle(m.model),turns:0,tokens:0,known:0}
    model.turns++
    if(Number.isSafeInteger(m.usage)&&m.usage>=0){
     model.known++;model.tokens+=m.usage;row.known++;row.tokens+=m.usage;total+=m.usage;seen++
    }
    models.set(m.model,model)
   }
  }
  return row
 })
 const fmt=n=>n.toLocaleString('ru-RU')
 const metric=(value,title)=>`<div><strong>${value}</strong><small>${title}</small></div>`
 function item(row){
  const info=row.tasks===undefined?'Ответов · '+row.turns:'Задач · '+row.tasks+'　Готово · '+row.done+(row.waiting?'　Ждут ответа · '+row.waiting:'')+(row.errors?'　С ошибкой · '+row.errors:'')
  return `<div class="insight-row"><span><b>${esc(row.name)}</b><small>${info}</small>${total&&row.tokens?`<span class="insight-bar"><i style="width:${100*row.tokens/total}%"></i></span>`:''}</span><strong>${row.known?fmt(row.tokens):'—'}</strong></div>`
 }
 const turns=rows.reduce((n,r)=>n+r.turns,0)
 popup('Сводка по проектам',`<div class="insight-overview">${metric(rows.length,'Проектов')}${metric(fmt(turns),'Ответов агентов')}${metric(seen?fmt(total):'—','Токенов')}</div>
 <h2>Проекты</h2>${rows.sort((a,b)=>b.tokens-a.tokens).map(item).join('')}
 <p class="insight-note">По сохранённым ответам на этом компьютере. Расход известен для ${seen} из ${turns} ответов. Полоса показывает долю учтённых токенов. Остаток подписки смотри в разделе «Подключение».</p>
 ${models.size?'<h2>Модели</h2>'+[...models.values()].sort((a,b)=>b.tokens-a.tokens).map(item).join(''):''}`,true)
}
async function exportTranscript(){
 const p=project(),t=task()
 if(!t||computerRun())return notice('Экспорт недоступен во время управления компьютером.')
 const title=s=>String(s||'').replace(/[\r\n]/g,' ')
 const data=['# '+title(t.title),title(p.name)+' · '+t.id,...t.messages.filter(m=>['user','assistant'].includes(m.role)).map(m=>{
  const name=m.role==='user'?'Вы':m.model?modelTitle(m.model):'Herness'
  const meta=[name,m.step,m.time].filter(Boolean).map(title).join(' · ')
  return '## '+meta+'\n\n'+(m.text||'')
 })].join('\n\n')+'\n'
 if(await invoke('transcript_save',{data})){dismiss();notice('Переписка сохранена')}
}
