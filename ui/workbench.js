// Files, unsaved edits and terminal output stay in the local window. The
// Chat button parks a local workspace in memory. An explicit close clears it.
const parkedDesks=new WeakMap(),editedDesks=new Set()
function editorPending(desk,value){
 if(editedDesks.has(desk)===value)return
 if(value)editedDesks.add(desk)
 else editedDesks.delete(desk)
 invoke('editor_dirty',{dirty:editedDesks.size>0}).catch(()=>notice('Перед выходом из Herness проверь несохранённые файлы.'))
}
function deskMarker(p){
 const stored=parkedDesks.get(p)
 if(!stored)return ''
 const dirty=editedDesks.has(stored)
 return `<span class="desk-marker" title="${dirty?'Есть несохранённые изменения':'Открытые вкладки'}">${dirty?'● ':''}${stored.count()||''}</span>`
}
function deskActivity(){
 const p=project(),stored=parkedDesks.get(p)
 const button=$('[data-do="workbench:console"]')
 button?.classList.toggle('desk-busy',!!stored?.running())
 const files=$('[data-do="workbench"]')
 files?.querySelector('.desk-marker')?.remove()
 if(stored)files?.insertAdjacentHTML('beforeend',deskMarker(p))
}
let loadingEditor
function deskEditor(){
 if(!loadingEditor)loadingEditor=new Promise((resolve,reject)=>{
  const script=document.createElement('script')
  script.src='code-editor.js'
  script.onload=()=>resolve(HernessCode.createEditor)
  script.onerror=()=>{loadingEditor=null;reject(Error('Не удалось открыть редактор. Проверь сборку Herness.'))}
  document.head.append(script)
 })
 return loadingEditor
}
// The native file guard handles one operation at a time. Queue preview
// resources with regular reads and writes, including quick-open navigation.
let deskFileQueue=Promise.resolve()
function deskFileAction(cwd,action,check){
 const work=deskFileQueue.then(()=>{
  // A phone grant can be revoked while a preview or another file is loading.
  check?.()
  return invoke('workbench_files',{cwd,action})
 })
 deskFileQueue=work.catch(()=>{})
 return work
}
function workbenchOpen(mode){
 const p=project(),cwd=p?.cwd
 if(!cwd||computerRun())return notice('Открой локальный проект, когда управление экраном свободно.')
 popup('Файлы · '+p.name,'<div id="workbench"></div>',true)
 const parent=$('#workbench'),stored=parkedDesks.get(p)
 if(stored){
  parkedDesks.delete(p);deskActivity()
  if(stored.cwd===cwd)return stored.resume(parent,mode)
  stored.destroy()
 }
 deskWorkspace(parent,{title:p.name,subtitle:cwd,dir:'',cwd,mode,
  current:()=>project()===p&&p.cwd===cwd&&!computerRun(),
  park:desk=>parkedDesks.set(p,desk),
  io:action=>deskFileAction(cwd,action)
 })
}
function deskWorkspace(parent,options){
 const {title,subtitle,cwd,remote,protocol,io,onBack,park}=options
 const prefix=remote?'srv':'wb',hasTerm=!remote||protocol==='ssh',privileged=remote&&rootProfile(options),canRoot=remote&&!privileged&&['ssh','sftp'].includes(protocol)
 const key=platform==='macOS'?'⌘':'Ctrl '
 const tool=(id,glyph,label,caption='')=>`<button type="button" class="desk-icon" id="${prefix}-${id}" title="${esc(label)}" aria-label="${esc(label)}">${icon(glyph,16)}${caption?'<span>'+caption+'</span>':''}</button>`
 const header=document.createElement('header'),root=document.createElement('div')
 header.className='desk-head'
 header.innerHTML=`<button class="desk-back" type="button" title="${remote?'Вернуться к подключениям':'Свернуть редактор и вернуться в чат'}">${icon('chevron-left',17)}${remote?'Серверы':'Чат'}</button>
 <div class="desk-id" title="${esc(subtitle)}">${icon(remote?'server':'folder-open',17)}
  ${privileged?'<b class="desk-root" title="Подключение с правами root">root</b>':''}<h2 id="modal-heading" class="cut">${esc(title)}</h2>${remote?`<span class="cut">${esc(privileged?options.host:subtitle)}</span>`:''}</div>
 <button type="button" class="desk-quick" title="${remote?'Открытые файлы и файлы из дерева':'Найти файл в проекте'}">${icon('search',15)}<span>Открыть файл</span><kbd>${key}P</kbd></button>
 <div class="desk-controls">${tool('sidebar','panel-left','Проводник ('+key+'B)')}
 ${hasTerm?tool('shell-tab','square-terminal','Терминал (Ctrl+`)','Терминал'):''}${ib('close','x','Закрыть рабочее окно')}</div>`
 root.className='desk'
 root.innerHTML=`<aside class="desk-browser" aria-label="Проводник"></aside>
  <div class="desk-vsplit" role="separator" aria-label="Ширина проводника" aria-orientation="vertical" tabindex="0"></div>
  <section class="desk-main" aria-label="Рабочая область">
   <div class="desk-document">
    <div class="desk-tabs" aria-label="Открытые файлы"></div>
    <div class="desk-empty" id="${prefix}-empty">
     ${icon('file-code-2',40)}
     <strong>Открыть файл</strong>
     <p>Выбери файл в проводнике${remote?' или введи путь на сервере.':' или найди его по имени.'}</p>
     <div class="desk-hints"><button type="button" data-quick>${icon('search')}Быстрый поиск<kbd>${key}P</kbd></button>
     <button type="button" data-files>${icon('panel-left')}Проводник<kbd>${key}B</kbd></button>
     ${hasTerm?`<button type="button" data-term>${icon('square-terminal')}Терминал<kbd>Ctrl &#96;</kbd></button>`:''}</div>
    </div>
    <div class="desk-editor" hidden>
     <div class="desk-bar">
      <button type="button" class="desk-filename" title="Скопировать путь"><span class="cut" id="${remote?'srv-file':'wb-path'}"></span>${icon('copy',14)}</button>
      <div class="desk-modes" role="group" aria-label="Режим просмотра" hidden>
       <button type="button" data-mode="code" title="Исходный код" aria-label="Код">${icon('code-xml',15)}<span>Код</span></button>
       <button type="button" data-mode="split" title="Код и результат рядом" aria-label="Рядом">${icon('columns-2',15)}<span>Рядом</span></button>
       <button type="button" data-mode="preview" title="Просмотр (${key}⇧V)" aria-label="Просмотр">${icon('eye',15)}<span>Просмотр</span></button>
      </div>
      ${tool('find','search','Найти и заменить ('+key+'F)')}${tool('wrap','wrap-text','Переносить строки')}
      ${tool('reload','refresh-cw',remote?'Заново прочитать с сервера':'Заново прочитать с диска')}
      <button type="button" class="primary desk-save" id="${prefix}-save" title="Сохранить (${key}S)" aria-label="Сохранить">${icon('save',15)}<span>Сохранить</span></button>
     </div>
     <div class="desk-panes">
      <div id="${remote?'srv-editor':'wb-editor'}" class="desk-code"></div>
      <div class="desk-preview-divider" role="separator" aria-label="Ширина кода" aria-orientation="vertical" aria-valuemin="30" aria-valuemax="70" aria-valuenow="50" tabindex="0"></div>
      <section class="desk-preview" tabindex="0" aria-label="Просмотр документа" hidden></section>
     </div>
     <div class="desk-foot">
      <span class="cut" id="${prefix}-status"></span>
      <span class="desk-preview-note" hidden title="Локальный просмотр без выполнения JavaScript и внешних запросов">${icon('shield-check',14)}Без скриптов</span>
      <button type="button" id="${prefix}-position" title="Перейти к строке (${key}G)"></button>
      <span class="desk-encoding"></span><span class="desk-lang"></span>
     </div>
    </div>
   </div>
   ${hasTerm?`<div class="desk-hsplit" role="separator" aria-label="Высота терминала" aria-orientation="horizontal" tabindex="0"></div>
    <div class="desk-terminal" id="${prefix}-shell"></div>`:''}
  </section>
  <div class="desk-alert" id="${prefix}-info" role="status" hidden></div>
  <div class="desk-shade" hidden></div>`
 const q=s=>root.querySelector(s)
 const get=name=>q('#'+prefix+'-'+name)||header.querySelector('#'+prefix+'-'+name)
 const shade=q('.desk-shade'),main=q('.desk-main'),body=q('.desk-document'),tabs=q('.desk-tabs')
 const documents=[]
 let previousHeader,events,observer,editor,terminal,explorer,file,pending,unmounted=false,disposed=false,saving=false,reading=false,wrap=null,request=0,searchIndex
 let side=innerWidth>=720,max=false,docked=hasTerm&&innerWidth>=720&&innerHeight>=570
 const active=()=>!disposed&&!unmounted&&root.isConnected&&modal.open
 const current=()=>active()&&options.current()
 const changed=doc=>doc&&doc.initial!==doc.text
 const report=text=>{
  const bar=get('info')
  bar.hidden=!text
  bar.replaceChildren()
  if(text){
   bar.append(document.createTextNode(String(text)))
   const clear=document.createElement('button')
   clear.type='button';clear.setAttribute('aria-label','Скрыть сообщение');clear.innerHTML=icon('x',15)
   clear.onclick=()=>report('')
   bar.append(clear)
  }
 }
 function wrapCode(){
  const value=wrap??(file?.previewMode==='split')
  get('wrap').setAttribute('aria-pressed',String(value))
  editor?.wrap(value)
 }
 const preview=deskPreview({root,get,remote,io,keys,focusEditor,report,wrapCode,
  current,
  cssDraft:path=>documents.find(d=>d.path===path&&changed(d))?.text,
  async open(path,fragment){
   await read(path)
   if(current()&&file?.path===path){preview.showFragment(fragment);explorer.reveal(path)}
  }
 })
 function sidebar(value){
  side=value
  root.classList.toggle('desk-side',value)
  get('sidebar').setAttribute('aria-pressed',String(value))
 }
 function shrink(){if(innerWidth<720)sidebar(false)}
 function dock(value,full=false,focus=true){
  if(!hasTerm)return
  max=!!(value&&full);docked=!!value
  root.classList.toggle('desk-docked',docked)
  root.classList.toggle('desk-max',max)
  get('shell-tab').setAttribute('aria-pressed',String(docked))
  terminal?.setMaximized(max)
  if(focus){
   shrink()
   if(value)terminal?.focus()
   else if(file&&!preview.focus())editor.focus()
   else q('[data-quick]').focus()
  }
 }
 function toggleTerminal(){
  if(!hasTerm)return
  dock(!docked||!q('.desk-terminal').contains(document.activeElement),max)
 }
 function focusEditor(){
  shrink()
  if(max)dock(true,false,false)
  if(file&&!preview.focus())editor.focus()
 }
 function dismiss(){
  if(!pending)return
  const prev=pending.focus
  pending=null;shade.hidden=true;shade.replaceChildren()
  main.inert=q('.desk-browser').inert=header.inert=false
  if(prev?.isConnected)prev.focus({preventScroll:true})
 }
 function overlay(html,kind){
  dismiss()
  pending={kind,focus:document.activeElement}
  shade.hidden=false
  shade.innerHTML=html
  main.inert=q('.desk-browser').inert=header.inert=true
 }
 function ask(title,text,label,action,danger=false,saveFirst){
  overlay(`<section class="desk-question" role="alertdialog" aria-modal="true" aria-labelledby="desk-question-title" id="${remote?'srv-ask':'wb-prompt'}">
   <strong id="desk-question-title">${esc(title)}</strong><p>${esc(text)}</p>
   <div><button type="button" class="plain" id="${remote?'srv-cancel':'wb-keep'}">Отмена</button>
    <button type="button" class="primary ${danger?'is-danger':''}" id="${remote?'srv-confirm':'wb-drop'}">${esc(label)}</button></div></section>`,'confirm')
  const [cancel,confirm]=shade.querySelectorAll('button')
  if(saveFirst){
   const save=document.createElement('button')
   save.type='button';save.className='primary';save.textContent='Сохранить'
   save.onclick=e=>{if(e.isTrusted&&current()){dismiss();saveFirst()}}
   confirm.className='plain is-discard'
   confirm.after(save)
  }
  cancel.onclick=dismiss
  confirm.onclick=e=>{if(e.isTrusted&&current()){dismiss();action()}}
  cancel.focus()
 }
 shade.onclick=e=>{if(e.target===shade)dismiss()}
 function guard(docs,next){
  if(saving||reading)return report('Дождись завершения операции с файлом.')
  const dirty=docs.filter(changed)
  if(!dirty.length)return next()
  const canSave=!remote&&dirty.length===1&&dirty[0]===file&&dirty[0].writable
  ask('Есть несохранённые правки',dirty.map(d=>d.path).join(', '),'Сбросить правки',next,true,canSave?()=>save(next):null)
 }
 function revealTab(){tabs.querySelector('.active')?.scrollIntoView({block:'nearest',inline:'nearest'})}
 const tabSize=new ResizeObserver(revealTab)
 tabSize.observe(tabs)
 function renderTabs(){
  tabs.hidden=!documents.length
  tabs.innerHTML=documents.map((d,i)=>`<div class="desk-tab ${d===file?'active':''} ${changed(d)?'changed':''}">
   <button type="button" data-tab="${i}" aria-pressed="${d===file}" title="${esc(d.path)}">
   ${deskIcon(d.path)}<span class="cut">${esc(deskBase(d.path))}${documents.some(x=>x.path!==d.path&&deskBase(x.path)===deskBase(d.path))?' · '+esc(deskParent(d.path)||title):''}</span>${d.root?'<b>root</b>':!d.writable?icon('lock',13):''}</button>
   <button type="button" class="desk-tab-x" data-close="${i}" title="Закрыть вкладку" aria-label="Закрыть ${esc(deskBase(d.path))}">${icon('x',14)}</button>
   </div>`).join('')
  revealTab()
 }
 function refresh(){
  editorPending(desk,documents.some(changed))
  if(!file)return
  const dirty=changed(file)
  tabs.querySelector('.active')?.classList.toggle('changed',dirty)
  get('save').disabled=!dirty||!file.writable||saving||reading
  get('save').hidden=!file.writable
  get('reload').disabled=saving||reading
  get('status').textContent=saving?'Сохранение…':!file.writable?(file.root?'root · Только чтение':'Только чтение'):dirty?'Есть правки':'Сохранено'
  editor.setReadOnly(!file.writable||saving||reading)
 }
 function select(doc,reset=false){
  if(saving||pending)return
  request++;reading=false
  if(file&&file!==doc)file.state=editor.capture()
  file=doc
  renderTabs()
  explorer.select(doc?.path||null)
  get('empty').hidden=!!doc
  q('.desk-editor').hidden=!doc
  report('')
  if(!doc){
   preview.select(null)
   refresh()
   editor?.open({})
   q('[data-quick]').focus()
   return
  }
  const opts={path:doc.path,text:doc.text,readOnly:!doc.writable}
  if(!reset&&doc.state)editor.restore(doc.state,opts)
  else if(reset)editor.open(opts)
  doc.state=null
  preview.select(doc)
  const name=q('.desk-filename .cut')
  name.textContent=doc.path
  name.title=doc.path+' · Скопировать путь'
  q('.desk-lang').textContent=deskType(doc.path)
  q('.desk-encoding').textContent='UTF-8 · '+doc.eol
  refresh()
  focusEditor()
 }
 function closeTab(doc){
  guard([doc],()=>{
   const at=documents.indexOf(doc)
   documents.splice(at,1)
   if(doc===file)select(documents[at]||documents.at(-1))
   else {renderTabs();refresh()}
  })
 }
 tabs.onclick=e=>{
  const b=e.target.closest('button')
  if(!b||!e.isTrusted||pending||saving)return
  if(b.dataset.tab!=null)select(documents[+b.dataset.tab])
  else closeTab(documents[+b.dataset.close])
 }
 tabs.onauxclick=e=>{
  const tab=e.target.closest('.desk-tab')
  if(e.button===1&&tab)closeTab(documents[+tab.querySelector('[data-tab]').dataset.tab])
 }
 async function read(path,rootAccess=false,reload=false){
  if(!current()||saving||pending||!path)return
  const old=documents.find(d=>d.path===path&&d.root===rootAccess)
  if(old&&!reload)return select(old)
  const ticket=++request
  reading=true;report('');refresh()
  const timer=setTimeout(()=>{if(ticket===request&&active())report('Открываю '+deskBase(path)+'…')},220)
  try{
   const [create,data]=await Promise.all([deskEditor(),io({op:'read',path,...(remote?{root:rootAccess}:{})})])
   if(!current()||ticket!==request)return
   if(!editor)editor=create(q('.desk-code'),{
    label:remote?'Удалённый файл':'Текст файла',onSave:save,
    onChange:text=>{if(file){file.text=text;refresh();preview.update()}},
    onPosition:(line,col)=>{get('position').textContent='Стр. '+line+' · Стлб. '+col}
   })
   const text=data.text.replace(/\r\n/g,'\n')
   const eol=data.eol||(text.includes('\r')||(/\r\n/.test(data.text)&&/(^|[^\r])\n/.test(data.text))?'Смешанные':data.text.includes('\r\n')?'CRLF':'LF')
   const writable=remote?!rootAccess&&protocol!=='ftp'&&eol!=='Смешанные':data.writable
   const doc={path,version:data.version,initial:text,text,writable,eol,root:rootAccess}
   if(old){doc.previewMode=old.previewMode;documents[documents.indexOf(old)]=doc}
   else documents.push(doc)
   select(doc,true)
  }catch(e){if(active()&&ticket===request)report(e)}
  finally{clearTimeout(timer);if(ticket===request){reading=false;refresh()}}
 }
 function showRoot(path){
  if(!path||!current())return
  ask('Прочитать файл от root?',path+' · root@'+options.host+' · Только чтение через SFTP по настроенному ключу.','Прочитать',()=>read(path,true,true))
 }
 function save(after){
  if(!file||!current()||pending||get('save').disabled)return
  const doc=file,text=doc.text,version=doc.version
  const commit=async()=>{
   if(!current()||file!==doc||doc.text!==text||doc.version!==version||saving)return
   saving=true;refresh();report('')
   try{
    const data=await io({op:'save',path:doc.path,version,text:remote&&doc.eol==='CRLF'?text.replace(/\n/g,'\r\n'):text})
    if(!active())return
    doc.initial=text;doc.version=data.version
    if(remote)notice('Файл сохранён и проверен')
   }catch(e){if(active())report(e)}
   finally{saving=false;refresh()}
   if(current()&&doc.version!==version&&!changed(doc)&&typeof after==='function')after()
  }
  if(remote)ask('Сохранить на сервере?',doc.path+' · '+subtitle,'Сохранить на сервере',commit)
  else commit()
 }
 function quick(){
  if(pending||!current()||saving)return
  overlay(`<section class="desk-palette" role="dialog" aria-label="Открыть файл">
   <label>${icon('search',18)}<input type="search" aria-label="Имя или путь файла" placeholder="${remote?'Открытые файлы и файлы в проводнике':'Имя или путь файла'}" spellcheck="false"><kbd>Esc</kbd></label>
   <div class="desk-results" role="listbox" aria-label="Файлы"></div><small></small></section>`,'quick')
  const token=pending,input=shade.querySelector('input'),out=shade.querySelector('.desk-results'),hint=shade.querySelector('small')
  let rows=[],at=0
  const paths=()=>[...new Set([...documents.filter(d=>!d.root).map(d=>d.path),...explorer.visible(),...(searchIndex?.paths||[])])]
  function draw(){
   const text=input.value.trim().toLowerCase().replaceAll('\\','/')
   const matches=paths().filter(path=>path.toLowerCase().includes(text))
   if(text)matches.sort((a,b)=>Number(deskBase(b).toLowerCase().startsWith(text))-Number(deskBase(a).toLowerCase().startsWith(text)))
   rows=matches.slice(0,60);at=0
   out.innerHTML=rows.map((path,i)=>`<button type="button" role="option" aria-selected="${!i}" id="desk-option-${i}" data-pick="${i}">${deskIcon(path)}<b class="cut">${esc(deskBase(path))}</b><span class="cut">${esc(deskParent(path))}</span></button>`).join('')||'<p>Совпадений нет</p>'
   hint.textContent=!remote&&!searchIndex?'Ищу файлы проекта…':searchIndex?.truncated?'Показана часть проекта. Остальные файлы доступны в проводнике.':'↑ ↓  Выбор     ↵  Открыть'
  }
  const pick=i=>{const target=rows[i];if(target){dismiss();read(target);if(!remote)explorer.reveal(target)}}
  input.oninput=draw
  input.onkeydown=e=>{
   if(e.key==='Enter'){e.preventDefault();return pick(at)}
   if(!rows.length||!['ArrowUp','ArrowDown'].includes(e.key))return
   e.preventDefault()
   out.children[at].setAttribute('aria-selected','false')
   at=(at+rows.length+(e.key==='ArrowDown'?1:-1))%rows.length
   out.children[at].setAttribute('aria-selected','true')
   out.children[at].scrollIntoView({block:'nearest'})
  }
  out.onclick=e=>{const b=e.target.closest('[data-pick]');if(e.isTrusted&&b)pick(+b.dataset.pick)}
  input.focus();draw()
  if(!remote)io({op:'index'}).then(data=>{
   if(current()&&token===pending){searchIndex=data;draw()}
  }).catch(()=>{if(current()&&token===pending)hint.textContent='Доступны файлы из проводника'})
 }
 function release(){
  observer?.disconnect();events?.abort()
  modal.classList.remove('desk-open')
  if(header.isConnected)header.replaceWith(previousHeader)
  root.remove()
 }
 function destroy(){
  if(disposed)return
  disposed=true;editorPending(desk,false)
  if(!unmounted)release()
  preview.destroy();tabSize.disconnect();panelSize.disconnect();explorer?.dispose();editor?.destroy();terminal?.destroy()
  documents.length=0;file=null;searchIndex=null
 }
 const desk={cwd,destroy,resume:attach,title,count:()=>documents.length,running:()=>terminal?.running()}
 function leave(back){
  if(pending)return dismiss()
  if(terminal?.running()&&!(back&&park)){
   dock(true,false)
   return report(remote?'Дождись завершения SSH-команды.':'Останови команду или дождись завершения.')
  }
  if(back&&park){
   if(saving||reading)return report('Дождись завершения операции с файлом.')
   preview.suspend();unmounted=true
   release();park(desk);deskActivity();modal.close()
   return
  }
  guard(documents,()=>{destroy();if(back&&onBack)onBack();else modal.close()})
 }
 function escape(e){
  if(!active())return
  e.preventDefault();e.stopImmediatePropagation()
  if(pending)return dismiss()
  if(innerWidth<720&&side)return sidebar(false)
  if(editor?.closePanel())return
  if(max&&!terminal?.running())return dock(true,false)
  leave(false)
 }
 function keys(e){
  if(!active()||!e.isTrusted||e.isComposing)return
  if(!pending&&e.key==='Escape'&&e.target===get('filter')&&!e.defaultPrevented)return escape(e)
  if(pending){
   if(e.key==='Escape')escape(e)
   if(e.key==='Tab'){
    const controls=[...shade.querySelectorAll('button,input')],i=controls.indexOf(document.activeElement)
    e.preventDefault();controls[(i+(e.shiftKey?-1:1)+controls.length)%controls.length].focus()
   }
   return
  }
  if(!(e.ctrlKey||e.metaKey)||e.altKey||e.defaultPrevented)return
  if(file&&!max&&e.code==='KeyV'&&e.shiftKey&&!e.repeat&&!e.target.closest?.('input,textarea,.term')&&preview.toggle()){
   e.preventDefault();return
  }
  const actions={KeyP:quick,KeyB:()=>sidebar(!side),Backquote:toggleTerminal,
   KeyS:save,KeyF:()=>{if(file&&!max)get('find').onclick()},KeyG:()=>{if(file&&!max)get('position').onclick()},
   KeyW:()=>file?closeTab(file):leave(false),
   Tab:()=>{if(file)select(documents[(documents.indexOf(file)+(e.shiftKey?-1:1)+documents.length)%documents.length])}}
  const action=actions[e.code]
  if(action){e.preventDefault();if(!e.repeat)action()}
 }
 function attach(nextParent,mode){
  unmounted=false
  previousHeader=modal.querySelector(':scope >header')
  previousHeader.replaceWith(header)
  modal.classList.add('desk-open')
  nextParent.replaceChildren(root)
  events=new AbortController()
  const opts={signal:events.signal}
  modal.addEventListener('cancel',escape,opts)
  modal.addEventListener('keydown',keys,opts)
  matchMedia('(max-width:719px)').addEventListener('change',e=>sidebar(!e.matches),opts)
  modal.addEventListener('close',()=>{if(!modal.open)destroy()},opts)
  observer=new MutationObserver(()=>{if(!root.isConnected)destroy()})
  observer.observe(modal,{childList:true})
  if(!explorer)return
  terminal?.update();revealTab();preview.resume()
  if(mode==='quick')quick()
  else if(mode==='console')dock(true,true)
  else if(file)focusEditor()
  else{if(max)dock(true,false,false);if(side)explorer.focus();else q('[data-quick]').focus()}
 }
 attach(parent)
 header.querySelector('.desk-back').onclick=()=>leave(true)
 header.querySelector('[data-do="close"]').onclick=e=>{e.preventDefault();e.stopPropagation();leave(false)}
 header.querySelector('.desk-quick').onclick=quick
 header.querySelector('.desk-quick').setAttribute('aria-label','Открыть файл')
 main.addEventListener('click',e=>{if(e.target===main)shrink()})
 root.addEventListener('keydown',e=>{
  if(e.target.closest('.desk-tree')&&e.key==='Escape'&&innerWidth<720){e.preventDefault();sidebar(false)}
 })
 get('sidebar').onclick=()=>sidebar(!side)
 q('[data-quick]').onclick=quick
 q('[data-files]').onclick=()=>{sidebar(true);explorer.focus()}
 if(hasTerm){
  q('[data-term]').onclick=()=>dock(true)
  get('shell-tab').onclick=()=>dock(!docked)
 }
 get('save').onclick=e=>{if(e.isTrusted)save()}
 get('find').onclick=()=>{preview.revealCode();editor.find()}
 get('position').onclick=()=>{preview.revealCode();editor.goToLine()}
 get('wrap').setAttribute('aria-pressed','false')
 get('wrap').onclick=()=>{wrap=get('wrap').getAttribute('aria-pressed')!=='true';wrapCode()}
 get('reload').onclick=()=>{
  const refreshFile=()=>file.root?showRoot(file.path):read(file.path,false,true)
  if(changed(file))ask('Обновить файл?',file.path+' · Несохранённые изменения будут потеряны.','Сбросить правки',refreshFile,true)
  else refreshFile()
 }
 q('.desk-filename').onclick=async()=>{
  try{await navigator.clipboard.writeText(file.path);notice('Путь скопирован')}
  catch{report('Не удалось скопировать путь. '+file.path)}
 }
 sidebar(side)
 explorer=deskExplorer(q('.desk-browser'),{...options,prefix,current,report,open:read,terminal:dock,canRoot,showRoot,folderChanged:()=>terminal?.update()})
 if(hasTerm)terminal=deskTerminal(q('.desk-terminal'),{prefix,cwd,
  name:()=>remote?'SSH · '+subtitle:explorer.shell(),
  location:()=>remote?'~':explorer.location(),current:()=>current()&&!pending,
  execute:remote?text=>io({op:'exec',text}):null,
  onHide:()=>dock(false),onMaximize:v=>dock(true,v),onBusy:value=>{get('shell-tab').classList.toggle('running',value);if(unmounted)deskActivity()}
 })
 const splitters=[]
 const panelSize=new ResizeObserver(()=>{for(const update of splitters)update()})
 panelSize.observe(root)
 function split(el,vertical){
  const panel=q(vertical?'.desk-browser':'.desk-terminal')
  const min=vertical?190:170
  const limit=()=>Math.max(min,vertical?Math.min(520,root.clientWidth-365):main.clientHeight-168)
  const size=()=>vertical?panel.offsetWidth:panel.offsetHeight
  const set=value=>{
   const n=Math.max(min,Math.min(limit(),value))
   root.style.setProperty(vertical?'--desk-left':'--desk-height',n+'px')
  }
  el.setAttribute('aria-valuemin',String(min))
  splitters.push(()=>{
   if(!el.getClientRects().length)return
   el.setAttribute('aria-valuemax',String(limit()))
   el.setAttribute('aria-valuenow',String(size()))
   el.setAttribute('aria-valuetext',size()+' пикс.')
  })
  panelSize.observe(panel)
  el.onpointerdown=e=>{
   if(e.button!==0)return
   e.preventDefault();el.setPointerCapture(e.pointerId)
   const start=vertical?e.clientX:e.clientY,old=size()
   el.onpointermove=event=>set(old+(vertical?event.clientX-start:start-event.clientY))
  }
  el.onlostpointercapture=()=>{el.onpointermove=null}
  el.ondblclick=()=>set(vertical?260:main.clientHeight*.33)
  el.onkeydown=e=>{
   const sign=vertical?{ArrowRight:1,ArrowLeft:-1}:{ArrowUp:1,ArrowDown:-1}
   if(e.key==='Home'||e.key==='End'){e.preventDefault();set(e.key==='Home'?min:limit())}
   else if(sign[e.key]){e.preventDefault();set(size()+sign[e.key]*24)}
  }
 }
 split(q('.desk-vsplit'),true)
 if(hasTerm)split(q('.desk-hsplit'),false)
 dock(docked,false,false)
 if(options.mode==='console')dock(true,true)
 else if(options.mode==='quick')quick()
 else if(side)explorer.focus()
 else q('[data-quick]').focus()
 return desk
}
