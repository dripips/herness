// Import only explicit snapshots. Never reuse a thread, grant, or remote session.
const localTime=seconds=>Number(seconds)>0?new Date(Number(seconds)*1000).toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'}):''
async function importList(p,cursor=null,archived=false){
 const v=memView
 v.preview=null
 const request=++v.rev
 popup('Импорт из Codex',`<div id="import-list">
 <div class="mem-head"><div class="seg"><button data-do="mem-archive:no" aria-pressed="${!archived}">Диалоги</button><button data-do="mem-archive:yes" aria-pressed="${archived}">Архив</button></div>
 <button class="plain" data-do="memory">К памяти</button></div>
 <p class="mem-note">Диалоги Codex из папки «${esc(p.name)}». Открой нужный диалог, чтобы посмотреть его перед добавлением.</p>
 <div class="mem-list">Ищу диалоги…</div></div>`,true)
 const list=$('#import-list .mem-list')
 try{
  const result=await invoke('history_list',{cwd:p.cwd,cursor,archived})
  if(v!==memView||v.rev!==request||!list.isConnected||!modal.open)return
  const items=result.items.filter(r=>!p.tasks.some(t=>t.importId===r.id))
  v.list={items,archived,cursor:result.cursor}
  list.innerHTML=(items.map((r,i)=>option('mem-pick:'+i,esc(r.title||'Диалог без названия'),esc(localTime(r.updated)),'message-square')).join('')||
   emptyMemory('На этой странице нет новых диалогов.'))+(result.cursor?'<button class="plain" data-do="mem-next">Следующая страница</button>':'')
 }catch(e){if(list.isConnected)list.innerHTML=emptyMemory(esc(e))}
}
async function importPreview(p,row){
 const v=memView
 const request=++v.rev
 popup('Предпросмотр импорта','<div id="import-preview">Читаю сообщения…</div>',true)
 const preview=$('#import-preview')
 try{
  const data=await invoke('history_read',{cwd:p.cwd,id:row.id})
  if(v!==memView||v.rev!==request||!preview.isConnected||!modal.open||data.id!==row.id)return
  v.preview=data
  preview.innerHTML=`<h3>${esc(data.title)}</h3>
  <p class="mem-note">Сообщений · ${number(data.messages.length)}. Пропущено · ${number(data.skipped)}. Проверь текст перед сохранением. Поиск и автоподбор будут учитывать этот диалог.</p>
  <div class="mem-original">${data.messages.map(m=>'<b>'+esc(types[m.role])+' · '+esc(localTime(m.time))+'</b>\n'+esc(m.text)).join('\n\n')||'Нет подходящих сообщений.'}</div>
  <small>Будет создана локальная копия с доступом на чтение. Исходная сессия останется в Codex. Агент не запускается.</small>
  <div class="mem-footer"><button class="plain" data-do="mem-import">Отмена</button>${data.messages.length?action('mem-save','Добавить в память'):''}</div>`
 }catch(e){if(preview.isConnected)preview.innerHTML=emptyMemory(esc(e))+action('mem-import','К списку')}
}
async function saveImported(p,v){
 const source=v.preview
 if(!source?.messages.length||v!==memView||project()!==p||p.tasks.some(t=>t.importId===source.id))return
 v.preview=null
 const messages=source.messages.map(m=>({role:m.role,time:localTime(m.time),at:Number(m.time)*1000||0,text:m.text}))
 const t=newTask(p,source.title||'Диалог из Codex',{importId:source.id,access:'read',messages})
 record(t,'Добавлена копия диалога Codex · '+messages.length+' сообщ.')
 await changeView('chat',true)
 notice('Диалог добавлен в память проекта')
}
