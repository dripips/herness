// Only explicitly selected title and text leave a project. No local paths, IDs,
// pinning, permissions or task history are part of the transfer.
const noteLifetime=3600000
function linkNoteSafe(note,p){
 if(!linkString(note?.title,120)||!linkString(note?.text,1500)||note.outdated||note.private)return false
 return !/[\r\n]/.test(note.title)&&linkTextSafe(note.title+'\n'+note.text,p)
}
function linkTextSafe(body,p){
 if(/[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/u.test(body))return false
 const path=p.cwd?.replaceAll('\\','/').toLowerCase()
 if(path?.length>1&&body.replaceAll('\\','/').toLowerCase().includes(path))return false
 if(/(?:\b[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|private|opt|tmp|var|etc|mnt|Volumes|root)\/)/i.test(body))return false
 return !/(?:authorization|cookie|password|passwd|passphrase|secret|api[_ -]?key|access[_ -]?key|token|пароль|токен|секрет)["']?\s*(?:[:=]|\bis\b)\s*\S|\b(?:bearer|basic)\s+\S+|-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA)[\w.-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b[a-z][\w+.-]*:\/\/[^\s/@]+@/i.test(body)
}
function linkNoteSource(peer,project){
 if(!trusted(peer)||!linkId(peer.id)||!linkKey(peer.session)||!linkKey(project?.key)||!project.local)return
 const remote=peer.projects.find(x=>x.key===project.key)
 if(remote?.local===project.local&&linkAccess(remote.access))return folderFor(remote.local)
}
function linkNoteTarget(peer,n){
 if(!trusted(peer)||!linkId(peer.id)||!linkKey(peer.session)||peer.session!==n?.session||!linkKey(n.key)||
    !linkKey(n.id)||!linkFresh(n.at,noteLifetime))return
 const g=grantFor(peer,n.key)
 if(!g?.pid||!linkAccess(g.access)||g.pid!==n.pid)return
 return folderFor(g.pid)
}
function linkNoteOffer(peer,project){
 const p=linkNoteSource(peer,project)
 if(!p||!p.memo.length)return ''
 const choices=p.memo.map((n,i)=>!linkNoteSafe(n,p)?'':`<label class="portable-item">
  <input type="radio" name="link-note" value="${i}"><span><strong>${esc(n.title)}</strong><small>${esc(n.text)}</small></span></label>`).join('')
 return `<details class="portable-list" id="link-note-offer" data-key="${project.key}" data-local="${esc(p.id)}" data-session="${peer.session}">
  <summary>${icon('chevron-down',15)}Отправить заметку</summary>
  <div class="pair"><span>${esc(p.name)} → ${esc(peer.name)} · ${esc(project.name)}</span>
  <small>${choices?'Проверь текст перед отправкой. Получатель сам решит, сохранять ли заметку.':'Нет доступных заметок. Устаревшие, приватные и потенциально чувствительные записи скрыты.'}</small></div>
  ${choices}${choices?'<div class="end"><button class="plain" data-do="link-note-send">Отправить заметку</button></div>':''}</details>`
}
function linkNoteReceive(peer,m){
 if(!trusted(peer)||m?.type!=='note'||!linkKey(m.key))return
 // Resolve the destination from the local grant only, even on a read-only link.
 const n={id:m.id,key:m.key,session:m.session,pid:grantFor(peer,m.key)?.pid,at:m.at,title:m.title,text:m.text}
 const p=linkNoteTarget(peer,n)
 if(!p||!linkNoteSafe(n,p))return
 peer.notes=(peer.notes||[]).filter(old=>linkNoteTarget(peer,old))
 // Keep receipts without text after accepting or declining, until replay expires.
 peer.noteSeen=(peer.noteSeen||[]).filter(r=>linkFresh(r.at,noteLifetime))
 if(peer.noteSeen.length>=128||peer.noteSeen.some(r=>r.id===n.id)||peer.notes.length>=24)return
 peer.noteSeen.push({id:n.id,at:n.at})
 if(peer.notes.some(old=>old.id===n.id||old.key===n.key&&old.title===n.title&&old.text===n.text))return
 peer.notes.push(n)
 notice('Получена заметка от '+peer.name)
}
function linkNoteConflict(p,n){
 const same=p.memo.filter(old=>old.title.trim().normalize().toLowerCase()===n.title.trim().normalize().toLowerCase())
 return same.some(old=>old.text===n.text)?'same':same.length?'copy':'new'
}
function linkNoteInbox(){
 const cards=[]
 for(const peer of network()?.peers||[])for(const n of peer.notes||[]){
  const p=linkNoteTarget(peer,n)
  if(!p||!linkNoteSafe(n,p))continue
  const state=linkNoteConflict(p,n),key=peer.id+'-'+n.id
  const hint=state==='same'?'Такая заметка уже есть.':state==='copy'?'Название занято. Исходная заметка сохранится.':'После сохранения заметка появится в памяти проекта.'
  cards.push(`<section class="portable-list">
   <div class="pair"><span>${esc(peer.name)} → ${esc(p.name)}</span><strong class="portable-copy">${esc(n.title)}</strong></div>
   <div class="portable-item"><span class="portable-copy">${esc(n.text)}</span></div>
   <div class="pair"><small>${hint}</small></div><div class="end">
    <button class="plain" data-do="link-note-skip:${key}">Пропустить</button>
    ${state==='same'?'':action('link-note-keep:'+key,state==='copy'?'Сохранить копию':'Сохранить')}
   </div></section>`)
 }
 return cards.length?`<section id="link-note-inbox"><h3>Входящие заметки · ${cards.length}</h3>${cards.join('')}</section>`:''
}
async function linkNoteAction(cmd,arg,peer,project){
 if(cmd==='link-note-send'){
  const form=$('#link-note-offer'),box=form?.querySelector('input:checked')
  if(!box)return notice('Выбери заметку для отправки.')
  const p=linkNoteSource(peer,project),n=p?.memo[Number(box.value)],label=box.closest('label')
  if(!p||form.dataset.key!==project.key||form.dataset.local!==p.id||form.dataset.session!==peer.session||
    !linkNoteSafe(n,p)||label.querySelector('strong').textContent!==n.title||
    label.querySelector('small').textContent!==n.text.replace(/\r\n?/g,'\n')){
   linkDraw()
   return notice('Заметка или доступ изменились. Проверь выбор заново.')
  }
  const button=form.querySelector('button')
  if(button.disabled)return
  button.disabled=true
  try{
   await peerSend(peer,{type:'note',key:project.key,id:linkNonce(),title:n.title,text:n.text})
   notice('Заметка отправлена. Получатель решит, сохранять ли её.')
  }finally{button.disabled=false}
 }else{
  if(!['link-note-keep','link-note-skip'].includes(cmd)||!arg)return
  const [sender,id]=arg.split('-'),from=findPeer(sender)
  const n=from?.notes?.find(note=>note.id===id)
  if(!n)return
  const p=linkNoteTarget(from,n)
  if(!p||!linkNoteSafe(n,p))return linkDraw()
  if(cmd==='link-note-keep'){
   let title=n.title
   const state=linkNoteConflict(p,n)
   if(state==='copy'){
    for(let i=1;;i++){
     const suffix=i===1?' (копия)':' (копия '+i+')'
     title=n.title.slice(0,120-suffix.length).replace(/[\uD800-\uDBFF]$/,'')+suffix
     if(linkNoteConflict(p,{title,text:n.text})==='new')break
    }
   }
   if(state!=='same')p.memo.unshift({title,text:n.text,pinned:false})
  }
  from.notes=from.notes.filter(note=>note!==n)
 }
 await persist()
 linkDraw()
}
