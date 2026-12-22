// Follow-up messages share the project's FIFO but never replace the running
// task's state, grant, team, error or session.
const hasDraft=key=>!!(drafts.get(key)||draftFiles(key).length||filesBusy(key))
const hasFollowups=t=>t?.followups?.some(q=>!q.paused)
function continuePlan(t,plan){
 // A preview can be confirmed before the preceding thread even exists.
 // Keep the approved sources and any explicit choice of a fresh session.
 plan.priorCount=t.messages.length
 plan.thread=t.thread||null
}
function removeFollowup(t,q){
 t.followups=t.followups.filter(item=>item!==q)
 if(!t.followups.length)delete t.followups
}
function followupList(t,entries){
 if(!t?.followups?.length)return ''
 const positions=new Map(entries.map(({q},i)=>[q,i+1]))
 return `<section class="followups" aria-label="Следующие сообщения" aria-live="polite">
 ${t.followups.map(q=>{
  const label=q.paused?'На паузе':'В очереди · '+positions.get(q)
  const lost=q.files?.length&&!pendingFiles.has(q)
  return `<div class="followup ${q.paused?'paused':''}">
   <details><summary>${icon(q.paused?'circle-pause':'clock-3',15)}<strong>${label}</strong>
    <span class="cut">${esc(q.text)}</span>${q.files?.length?icon('paperclip',14):''}${icon('chevron-down',14)}</summary>
    <p>${esc(q.text)}${fileReceipt(q.files)}</p>
    <small>${esc(modeLabels[q.mode])} · ${esc(accessLabels[q.access])}${lost?' · Прикрепи файлы заново.':''}</small>
   </details>
   <button class="followup-edit" data-do="followup-edit:${q.seq}">${icon('pencil',14)}${q.paused?'Вернуть в поле ввода':'Снять с очереди'}</button>
   ${ib('followup-delete:'+q.seq,'trash-2','Удалить сообщение из очереди')}
  </div>`
 }).join('')}
 </section>`
}
async function followupAction(t,cmd,arg){
 const q=t?.followups?.find(item=>String(item.seq)===arg)
 if(!q){dismiss();return notice('Этого сообщения уже нет в очереди.')}
 if(cmd==='followup-edit')return withdraw(t,q)
 if(cmd==='followup-delete')return popup('Удалить сообщение из очереди?',
  paragraph(esc(q.text.slice(0,320))+fileReceipt(q.files))+actions('followup-remove:'+q.seq,'Удалить','close','Отмена'))
 if(cmd==='followup-remove'){
  removeFollowup(t,q)
  record(t,'Запрос удалён из очереди · № '+q.seq)
  dismiss();render();await persist()
 }
}
