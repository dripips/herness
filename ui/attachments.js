// Drafts are local to a chat. Captured snapshots remain valid while a plan is open.
const attachmentDrafts=new Map(),attachmentReads=new Map(),noAttachments=Object.freeze([])
const draftFiles=(key=activeId())=>attachmentDrafts.get(key)||noAttachments
const filesBusy=(key=activeId())=>attachmentReads.has(key)
const attachmentLimit=6,attachmentMaxSize=10*1024*1024
function checkAttachments(files){
 if(files.length>attachmentLimit)throw Error('К запросу можно прикрепить до 6 файлов.')
 let bytes=0
 for(const f of files){
  if(!f?.id||!f.name||!Number.isSafeInteger(f.size)||f.size<0||!['image','text'].includes(f.kind))
   throw Error('Не удалось прочитать вложение. Попробуй выбрать файл заново.')
  if(f.size>attachmentMaxSize)throw Error('Размер файла превышает 10 МБ.')
  if(f.kind==='text'){
   if(typeof f.text!=='string')throw Error('Не удалось извлечь текст. Выбери файл заново.')
   const length=new TextEncoder().encode(f.text).length
   if(length>100*1024)throw Error('В одном файле может быть до 100 КБ текста.')
   bytes+=length
  }
 }
 if(bytes>140*1024)throw Error('В файлах больше 140 КБ текста. Сократи текст или отправь файлы по отдельности.')
}
function redrawAttachments(key){
 const box=$('#attachments')
 if(!box||key!==activeId())return
 box.innerHTML=renderAttachments(key)
 refreshAuto()
}
function setDraftFiles(key,files){
 checkAttachments(files)
 attachmentReads.delete(key)
 if(files.length)attachmentDrafts.set(key,Object.freeze(files.map(f=>Object.freeze({...f}))))
 else attachmentDrafts.delete(key)
 redrawAttachments(key)
}
function clearFiles(key=activeId()){setDraftFiles(key,[])}
function moveFiles(from,to){
 if(from===to)return true
 if(filesBusy(from)||filesBusy(to)||draftFiles(to).length)return false
 if(draftFiles(from).length){
  attachmentDrafts.set(to,draftFiles(from))
  attachmentDrafts.delete(from)
  redrawAttachments(from)
  redrawAttachments(to)
 }
 return true
}
function attachmentSize(bytes){
 const value=bytes>=1048576?bytes/1048576:bytes>=1024?bytes/1024:bytes
 return value.toLocaleString('ru-RU',{maximumFractionDigits:1})+(bytes>=1048576?' МБ':bytes>=1024?' КБ':' Б')
}
function attachmentImage(f){
 return f.kind==='image'&&/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/i.test(f.preview)?
  `<img alt="" draggable="false" src="${esc(f.preview)}">`:''
}
function renderAttachments(key=activeId()){
 const files=draftFiles(key),busy=filesBusy(key)
 if(!files.length&&!busy)return ''
 const chips=files.map((f,i)=>{
  const name=esc(f.name),ext=f.name.match(/\.[a-z0-9]{1,6}$/i)?.[0]
  const label=ext&&f.name!==ext?`<span class="cut">${esc(f.name.slice(0,-ext.length))}</span>${esc(ext)}`:`<span class="cut">${name}</span>`
  return `<div class="attach-chip">
   <button class="attach-open" data-do="attach-preview:${i}" title="${name}" aria-label="Посмотреть ${name}">
    <span class="attach-thumb">${attachmentImage(f)||icon(f.kind==='image'?'scan-eye':'file-text',18)}</span>
    <span class="attach-meta"><b>${label}</b><small>${attachmentSize(f.size)}</small></span>
   </button>
   ${ib('attach-remove:'+i,'x','Убрать '+f.name)}
  </div>`
 }).join('')
 const loading=busy?'<div class="attach-loading" role="status">'+icon('loader-circle',16)+'Читаю файлы…</div>':''
 return `<div class="attach-list" role="group" aria-label="Вложения" aria-live="polite">${chips}${loading}</div>`
}
function readAttachment(file){
 return new Promise((resolve,reject)=>{
  const reader=new FileReader()
  reader.onerror=reader.onabort=()=>reject(Error('Не удалось прочитать файл. Выбери его через скрепку.'))
  reader.onload=()=>resolve(reader.result.slice(reader.result.lastIndexOf(',')+1))
  reader.readAsDataURL(file)
 })
}
async function addAttachments(key,files){
 if(filesBusy(key))return notice('Подожди, пока загрузятся выбранные файлы.')
 const previous=draftFiles(key)
 if(previous.length+(files?.length||1)>attachmentLimit)return notice('К запросу можно прикрепить до 6 файлов.')
 const token={}
 attachmentReads.set(key,token)
 redrawAttachments(key)
 try{
  const added=[]
  if(files){
   if(files.some(file=>file.size>attachmentMaxSize))throw Error('Размер файла превышает 10 МБ.')
   // Read sequentially so only one large base64 string crosses IPC at a time.
   for(const file of files){
    const base64=await readAttachment(file)
    if(attachmentReads.get(key)!==token)return
    const name=file.name||'Снимок.png'
    added.push(await invoke('paste_attachment',{name,base64}))
    if(attachmentReads.get(key)!==token)return
   }
  }else added.push(...await invoke('choose_attachments'))
  if(attachmentReads.get(key)===token&&added.length)setDraftFiles(key,[...previous,...added])
 }catch(e){
  if(attachmentReads.get(key)===token)notice(e?.message||String(e))
 }finally{
  if(attachmentReads.get(key)===token){
   attachmentReads.delete(key)
   redrawAttachments(key)
  }
 }
}
async function attachmentAction(cmd,arg){
 const key=activeId(),files=draftFiles(key)
 if(cmd==='attach-pick'){
  await addAttachments(key)
  if(key===activeId()&&!modal.open)$('#input')?.focus()
  return
 }
 const index=Number(arg),file=files[index]
 if(!file)return
 if(cmd==='attach-remove'){
  if(filesBusy(key))return notice('Дождись завершения чтения файлов.')
  setDraftFiles(key,files.filter((_,i)=>i!==index))
  $('#input')?.focus()
 }
 if(cmd==='attach-preview'){
  const text=file.kind==='text'
  const html=text?`<pre>${esc(file.text)}</pre>`:attachmentImage(file)||paragraph('Миниатюра недоступна.')
  popup(file.name,`<div class="attach-view"><small>${text?'Текст для отправки':'Миниатюра'} · ${attachmentSize(file.size)}</small>${html}</div>`,true)
  modal.classList.add('attach-modal')
 }
}
function initAttachments(){
 const hasFiles=data=>data&&(data.files?.length||Array.from(data.types||[]).includes('Files')||
  Array.from(data.items||[]).some(item=>item.kind==='file'))
 const ready=()=>!modal.open&&$('#input')
 function receive(e,data){
  if(!hasFiles(data))return
  // A clipboard image may also carry a text or file URL representation.
  e.preventDefault()
  if(!ready())return notice('Открой задачу, чтобы прикрепить файлы.')
  const files=data.files?.length?[...data.files]:Array.from(data.items||[]).filter(i=>i.kind==='file').map(i=>i.getAsFile()).filter(Boolean)
  if(!files.length)return notice('Выбери файл через скрепку.')
  addAttachments(activeId(),files)
 }
 document.addEventListener('paste',e=>{
  if(ready()&&(e.target.id==='input'||!e.target.closest?.('input,textarea,[contenteditable]')))receive(e,e.clipboardData)
 })
 const reset=()=>document.body.classList.remove('attach-drag')
 document.addEventListener('dragover',e=>{
  if(!hasFiles(e.dataTransfer))return
  e.preventDefault()
  e.dataTransfer.dropEffect=ready()?'copy':'none'
  document.body.classList.toggle('attach-drag',!!ready())
 })
 document.addEventListener('dragleave',e=>{if(!e.relatedTarget)reset()})
 document.addEventListener('dragend',reset)
 window.addEventListener('blur',reset)
 document.addEventListener('drop',e=>{reset();receive(e,e.dataTransfer)})
}
