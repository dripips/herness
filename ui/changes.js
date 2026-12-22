// The local viewer is ephemeral. Neither previews nor selections enter project
// state, model context or transfer documents. Read a file only on explicit click.
function openChanges(){
 const p=project()
 if(!p?.cwd)return notice('Сначала открой локальный проект')
 popup('Изменения · '+p.name,'<div id="changes"></div>',true)
 modal.classList.add('changes-modal')
 const root=$('#changes')
 const active=()=>root.isConnected&&modal.open&&project()===p
 const hint=text=>`<div class="change-hint" role="status">${esc(text)}</div>`
 const reload='<button class="ib" data-change-refresh title="Обновить изменения" aria-label="Обновить изменения">'+icon('refresh-cw')+'</button>'
 const groups={staged:'В индексе',unstaged:'В рабочей копии',untracked:'Не отслеживаются',conflict:'Конфликты',branch:'В коммитах ветки'}
 const statuses={M:'Изменён',A:'Добавлен',D:'Удалён',U:'Конфликт',T:'Изменён тип','?':'Новый'}
 let repos=[],repo='',info,branch=false,selected=-1,detail=null,revision=0,partial=false

 async function scan(){
  const rev=++revision
  root.innerHTML=hint('Ищу репозитории в папке проекта…')
  try{
   const data=await invoke('change_repos',{cwd:p.cwd})
   if(!active()||rev!==revision)return
   repos=data.repos
   partial=data.truncated
   if(!repos.length){
    root.innerHTML=hint(partial?'Поиск ограничен размером папки. Открой нужный репозиторий как проект.':'Не найдено репозиториев Git с локальной папкой .git. Проверь папку проекта.')+reload
    return
   }
   if(!repos.includes(repo)){repo=repos[0];branch=false}
   load()
  }catch(e){if(active()&&rev===revision)root.innerHTML=hint(e)+reload}
 }

 async function load(){
  const rev=++revision
  selected=-1
  detail=null
  root.innerHTML=`<div class="change-bar">
   ${icon('folder-git-2',19)}
   <select id="change-repo" aria-label="Репозиторий">${repos.map((r,i)=>`<option value="${i}" ${repo===r?'selected':''}>${esc(r==='.'?p.name+' · корень':r)}</option>`).join('')}</select>
   <span id="change-ref"></span>${reload}</div>
   ${partial?'<small>Поиск ограничен размером папки. Для полного списка открой вложенный проект.</small>':''}
   <div id="change-body">${hint('Проверяю локальные изменения…')}</div>`
  const body=root.querySelector('#change-body')
  try{
   const data=await invoke('change_list',{cwd:p.cwd,repo,branch})
   if(!active()||rev!==revision)return
   info=data
   const ref=info.branch||'HEAD'
   const short=info.commit?.slice(0,8)||'без коммитов'
   $('#change-ref').innerHTML=`${icon('git-branch',15)}<b class="cut" title="${esc(ref)}">${esc(ref)}</b><small>${esc(short)}</small>`
   const available=info.base&&info.commit
   const base=info.base?'От '+info.base:'Нет базовой ветки'
   body.innerHTML=`<div class="change-modes">
    <div class="seg"><button data-change-mode="local" aria-pressed="${!branch}">Локальные</button>
     <button data-change-mode="branch" aria-pressed="${branch}" ${available?'':'disabled'} title="${esc(base)}"><span class="cut">${esc(base)}</span></button></div>
    <small>${branch?'Коммиты после общей точки ветвления':'Только на этом компьютере'}</small>
   </div>
   <div class="change-grid">
    <div class="change-nav">
     <input type="search" id="change-search" aria-label="Поиск по пути" placeholder="Поиск по пути">
     <div id="change-files"></div>
    </div>
    <div id="change-preview">${hint(info.files.length?'Выбери файл, чтобы увидеть изменения.':branch?'В этой ветке нет изменений относительно базы.':'Локальных изменений нет.')}</div>
   </div>
   ${info.truncated?'<small>Список изменений неполный. Показаны доступные пути, до 1 000 записей.</small>':''}
   ${typeof forgePanel==='function'?forgePanel(p.cwd,repo,info):''}`
   drawFiles()
   if(typeof forgeMounted==='function')forgeMounted()
  }catch(e){
   if(active()&&rev===revision)body.innerHTML=hint(e)+(branch?'<button class="plain" data-change-mode="local">К локальным изменениям</button>':'')
  }
 }

 function drawFiles(){
  const query=$('#change-search').value.toLowerCase().trim()
  $('#change-files').innerHTML=Object.entries(groups).map(([scope,title])=>{
   const hits=[]
   info.files.forEach(({scope:key,path,status},i)=>{
    if(key!==scope||!path.toLowerCase().includes(query))return
    const name=path.lastIndexOf('/')+1
    hits.push(`<button data-change-file="${i}" aria-pressed="${i===selected}" title="${esc(path+' · '+(statuses[status]||status))}">
     <span class="change-letter" data-kind="${esc(status)}" aria-label="${esc(statuses[status])}">${esc(status)}</span>
     <span><b class="cut">${esc(path.slice(name))}</b>${name?`<small class="cut">${esc(path.slice(0,name))}</small>`:''}</span>
    </button>`)
   })
   return hits.length?`<h3>${esc(title)} <span>${hits.length}</span></h3>`+hits.join(''):''
  }).join('')||hint(query?'Нет совпадений':'Нет файлов')
 }

 async function read(index){
  selected=index
  detail=null
  const rev=++revision
  const {path,scope}=info.files[index]
  root.querySelectorAll('[data-change-file]').forEach(b=>b.setAttribute('aria-pressed',String(+b.dataset.changeFile===index)))
  const preview=$('#change-preview')
  preview.innerHTML=hint('Читаю файл…')
  try{
   const data=await invoke('change_file',{cwd:p.cwd,repo,scope,path})
   if(!active()||revision!==rev)return
   detail=data
   show(false)
  }catch(e){
   if(active()&&revision===rev)preview.innerHTML=hint(e)
  }
 }

 function show(content){
  if(!detail)return
  const {path,status,scope}=info.files[selected]
  const text=(content?detail.content:detail.diff)||''
  let old=0,next=0
  const rows=text.split('\n').map((line,i)=>{
   if(content)return `<span><i>${i+1}</i>${esc(line)}</span>`
   const head=line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/)
   if(head){old=+head[1];next=+head[2];return `<span class="change-hunk">${esc(line)}</span>`}
   const add=line.startsWith('+'),del=line.startsWith('-'),meta=line.startsWith('\\')
   return `<span class="${add?'change-added':del?'change-removed':''}"><i>${add||meta?'':old++}</i><i>${del||meta?'':next++}</i>${esc(line)}</span>`
  }).join('')
  const label=status==='D'?'До удаления':'Файл'
  $('#change-preview').innerHTML=`<div class="change-head">
    <span><b>${esc(path)}</b><small>${esc(groups[scope])} · ${esc(statuses[status]||status)}</small></span>
    <div class="seg"><button data-change-view="diff" aria-pressed="${!content}">Diff</button>
    <button data-change-view="file" aria-pressed="${content}">${label}</button></div>
   </div>
   ${text?`<div class="change-scroll" tabindex="0"><pre>${rows}</pre></div>`:hint(detail.note||(content?'Пустой файл':'Нет текстовых отличий. Проверь тип файла и права доступа.'))}`
 }

 scan()
 root.addEventListener('change',e=>{
  if(e.target.id!=='change-repo')return
  repo=repos[+e.target.value]
  branch=false
  load()
 })
 root.addEventListener('input',e=>{if(e.target.id==='change-search')drawFiles()})
 root.addEventListener('click',e=>{
  const b=e.target.closest('button')
  if(!b||!active())return
  const d=b.dataset
  if('changeRefresh' in d)scan()
  if(d.changeMode){branch=d.changeMode==='branch';load()}
  if('changeFile' in d)read(+d.changeFile)
  if(d.changeView)show(d.changeView==='file')
 })
}
