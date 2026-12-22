// Device messages never contain paths, native attachment IDs or gallery IDs.
// A random handle exists only for a visible entry of this grant and this chat.
const phonePictures=new WeakMap(),phoneMediaChanges=new WeakMap()
function phoneMediaChanged(t){
 phoneMediaChanges.set(t,(phoneMediaChanges.get(t)||0)+1)
 schedulePhoneUpdate(true)
}
function phonePicture(g,t,owner,field,ref){
 let chats=phonePictures.get(g)
 if(!chats)phonePictures.set(g,chats=new WeakMap())
 let items=chats.get(t)
 if(!items)chats.set(t,items=new Map())
 for(const [id,item] of items)if(item.owner===owner&&item.ref===ref&&item.field===field)return id
 if(items.size>=1024)items.delete(items.keys().next().value)
 const id=linkNonce()
 items.set(id,{owner,field,ref,native:field==='files'?ref.thumbnail:ref.id})
 return id
}
function phoneMedia(p,t,g,m){
 const media=[]
 if(m.role==='user'&&Array.isArray(m.files)){
  for(const f of m.files.slice(0,6)){
   const name=phoneText(p,f?.name,180)||'Вложение'
   const size=Number.isSafeInteger(f?.size)?f.size:0
   if(f?.kind==='image'&&linkId(f.thumbnail)){
    media.push({id:phonePicture(g,t,m,'files',f),type:'image',previewOnly:true,mime:'image/png',name,size})
   }else media.push({id:'',type:'file',name,size,mime:''})
  }
 }
 const generated=owner=>{
  if(!Array.isArray(owner.generated))return
  for(const x of owner.generated.slice(0,8)){
   if(!linkId(x?.id))continue
   const id=phonePicture(g,t,owner,'generated',x)
   media.push({id,type:'image',name:'Изображение '+(media.length+1)+'.png',mime:'image/png',size:Number.isSafeInteger(x.size)?x.size:0})
  }
 }
 if(m.role==='assistant')generated(m)
 // Images recovered without a matching run are shown at the end on desktop.
 if(m===t.messages.at(-1))generated(t)
 return media
}
async function phoneImage(p,t,g,params,valid){
 const {id,offset}=params
 const source=linkKey(id)&&phonePictures.get(g)?.get(t)?.get(id)
 const denied='Изображение недоступно. Обнови чат.'
 if(!source||!Number.isSafeInteger(offset)||offset<0||offset>=32*1024*1024)throw Error(denied)
 const {owner,field,ref,native}=source
 const visible=()=>valid()&&phoneTask(p,t.id)===t&&(owner===t||t.messages.includes(owner))&&
  owner[field]?.includes(ref)&&(field==='files'?ref.thumbnail:ref.id)===native
 if(!visible())throw Error(denied)
 const preview=field==='files'||params.preview===true
 const result=await invoke('phone_image',{cwd:p.cwd,task:t.id,id:native,preview,offset}).catch(()=>{throw Error(denied)})
 if(!visible())throw Error(denied)
 return result
}
async function savePhonePreviews(p,t,m,files){
 if(!network()?.enabled||!network().peers.some(peer=>peer.grants.some(g=>g.companion&&g.pid===p.id)))return
 const active=()=>phoneTask(p,t.id)===t&&t.messages.includes(m)
 let changed=false
 for(const [i,file] of files.entries()){
  if(!active())return
  m.files[i].size=file.size
  if(file.kind!=='image')continue
  const thumbnail=await invoke('phone_preview',{cwd:p.cwd,task:t.id,id:file.id}).catch(()=>null)
  if(!linkId(thumbnail)||!active())continue
  m.files[i].thumbnail=thumbnail
  changed=true
 }
 if(changed){
  phoneMediaChanged(t)
  await persist()
 }
}

// A transfer stays in memory until its last chunk. Only then pass the bytes
// through the same parser and image normalization as a local paste.
const phoneUploads=new Map(),phoneChunk=45*1024,phoneBatch=20*1024*1024
const phoneUploadExpired='Вложение недоступно. Прикрепи файл ещё раз.'
function discardPhoneFile(file){
 if(file?.kind==='image')invoke('discard_attachment',{id:file.id}).catch(()=>{})
}
function forgetPhoneUpload(u,consumed=false){
 if(phoneUploads.get(u.id)!==u)return
 clearTimeout(u.timer)
 phoneUploads.delete(u.id)
 if(!consumed)discardPhoneFile(u.file)
}
function releasePhoneUploads(peer,key){
 for(const u of phoneUploads.values())if(u.peer===peer&&(!key||u.g.key===key))forgetPhoneUpload(u)
}
async function uploadPhoneMedia(p,t,g,peer,params,valid){
 const {upload:id,name,size,offset,data}=params
 if(!linkKey(id)||!linkString(name,255)||name==='.'||name==='..'||/[\\/:\p{Cc}]/u.test(name)||
    !Number.isSafeInteger(size)||size<=0||size>attachmentMaxSize||
    !Number.isSafeInteger(offset)||offset<0||typeof data!=='string'||!data.length||
    data.length>phoneChunk*4/3||data.length%4)throw Error('Проверь имя и размер файла. Максимум 10 МиБ.')
 let raw
 try{raw=atob(data)}catch{throw Error('Некорректный блок вложения.')}
 if(!raw.length||btoa(raw)!==data||offset+raw.length>size)throw Error('Проверь размер блока вложения.')
 const allowed=()=>valid()&&phoneScope(g,'read')&&phoneCanSend(t)&&(!t||phoneTask(p,t.id)===t)
 if(!allowed())throw Error(phoneUploadExpired)
 let u=phoneUploads.get(id)
 if(!u){
  if(offset)throw Error(phoneUploadExpired)
  let total=0,mine=0,count=0
  for(const item of phoneUploads.values()){
   total+=item.size
   if(item.g===g){mine+=item.size;count++}
  }
  if(count>=12||mine+size>2*phoneBatch||total+size>3*phoneBatch||phoneUploads.size>=48)
   throw Error('Слишком много незавершённых вложений. Попробуй позже.')
  u={id,peer,g,t,name,size,next:0,parts:[]}
  phoneUploads.set(id,u)
 }
 if(u.g!==g||u.peer!==peer||u.t!==t||u.name!==name||u.size!==size)throw Error(phoneUploadExpired)
 // Retries after a dropped acknowledgement must not append the same bytes twice.
 if(offset===u.lastOffset&&u.lastData===data){
  if(u.preparing)await u.preparing
 }else{
  if(offset!==u.next||u.preparing||u.file||u.parts.length>=512)throw Error('Нарушен порядок блоков вложения.')
  clearTimeout(u.timer)
  u.timer=setTimeout(()=>forgetPhoneUpload(u),10*60*1000)
  u.lastOffset=offset;u.lastData=data
  u.parts.push(raw)
  u.next+=raw.length
  if(u.next===size){
   const base64=btoa(u.parts.join(''))
   delete u.parts
   u.preparing=invoke('paste_attachment',{name,base64}).then(file=>{
    if(phoneUploads.get(id)!==u){discardPhoneFile(file);throw Error(phoneUploadExpired)}
    u.file=file
    checkAttachments([file])
    if(attachmentWarning([file]))throw Error('Возможны секретные данные. Проверь файл перед отправкой.')
   }).catch(error=>{
    forgetPhoneUpload(u)
    throw Error(typeof error==='string'?error:error?.message||'Не удалось прочитать файл.')
   })
   await u.preparing
  }
 }
 if(!allowed()||phoneUploads.get(id)!==u)throw Error(phoneUploadExpired)
 return {next:u.next,total:size,complete:!!u.file}
}
function phoneAttachments(g,t,ids=[]){
 if(!Array.isArray(ids)||ids.length>attachmentLimit||new Set(ids).size!==ids.length)throw Error('Прикрепи до 6 разных файлов.')
 const items=ids.map(id=>{
  const u=linkKey(id)&&phoneUploads.get(id)
  if(!u?.file||u.g!==g||u.t!==t)throw Error(phoneUploadExpired)
  return u
 })
 if(items.reduce((sum,u)=>sum+u.size,0)>phoneBatch)throw Error('Общий размер вложений превышает 20 МиБ.')
 const files=items.map(u=>u.file)
 checkAttachments(files)
 if(hasImages(files)&&!compatibleModels(files).length)throw Error('В доступных моделях нет поддержки изображений.')
 return {files,consume(){
  if(items.some(u=>phoneUploads.get(u.id)!==u))throw Error(phoneUploadExpired)
  for(const u of items)forgetPhoneUpload(u,true)
 }}
}
