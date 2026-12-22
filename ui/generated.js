const generatedId=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id)
// Links stay inert in Markdown. Only the native store can turn a local
// Codex reference into a scoped gallery ID.
const generatedLink=/!?\[([^\]\n]{0,256})\]\(<?(?:[a-zA-Z]:[\\/]|[/\\])[^<>)\r\n]*?[/\\]generated_images[/\\][\w-]+[/\\][\w-]+\.(?:png|jpe?g|webp)>?\)/g
function generatedText(m){
 if(!m.generated?.length||!m.text.includes('generated_images'))return m.text
 return m.text.replace(generatedLink,(_,label)=>/^(?:открыть|показать|скачать|open|view|download)(?:\s|$)/i.test(label.trim())?'':label).trim()
}
const importsByMessage=new WeakMap()
function importPictures(p,t){
 if(!t?.thread||t.remote||t.portable)return
 const candidates=t.messages.filter(m=>m.role==='assistant'&&m.runId&&!m.generated?.length&&
   !importsByMessage.has(m)&&m.text?.includes('generated_images')&&m.text.match(generatedLink)).slice(-16)
 if(!candidates.length)return
 const thread=t.thread
 const pending=invoke('generated_links',{cwd:p.cwd,task:t.id,thread,runIds:candidates.map(m=>m.runId)}).then(entries=>{
  if(t.thread!==thread||!p.tasks.includes(t))return
  let changed=false
  for(const entry of entries){
   const m=candidates.find(m=>m.runId===entry.runId)
   if(!m||m.generated?.length||!t.messages.includes(m))continue
   const images=entry.generated.filter(x=>generatedId(x?.id))
   if(!images.length)continue
   m.generated=images
   delete m.imageWarning
   changed=true
  }
  if(changed){
   phoneMediaChanged(t)
   if(task()===t&&view==='chat'){
    const box=$('.conversation')
    render(!!box&&box.scrollHeight-box.scrollTop-box.clientHeight<60)
   }
   return persist()
  }
 }).catch(()=>{}).finally(()=>{
  for(const m of candidates)importsByMessage.set(m,null)
 })
 for(const m of candidates)importsByMessage.set(m,pending)
}
function localPicture(t,text){
 if(db.mode!=='auto'||!t||t.state!=='done'||t.portable||t.remote||t.pending||hasFollowups(t)||live.has(t.id)||effective(t)==='full')return
 if(!/^(?:открой|покажи)(?: мне)? (?:(?:его|е[её]|это изображение|эту картинку|картинку|изображение|фото|рисунок)(?: в полном размере)?|в полном размере)[.!?]?$/i.test(text.trim()))return
 const m=t.messages.at(-1)
 if(m?.role==='assistant'&&!t.outdated?.['assistant:'+(t.messages.length-1)]&&(m.generated?.length===1||!m.generated?.length&&importsByMessage.get(m)))return m
}
async function showPicture(t,m,text){
 if(!m.generated?.length)await importsByMessage.get(m)
 if(task()!==t||view!=='chat'||modal.open||t.messages.at(-1)!==m||draftRequest(t.id)!==text||
    draftFiles(t.id).length||filesBusy(t.id)||computerChosen()||live.has(t.id))return
 if(m.generated?.length!==1||!generatedId(m.generated[0].id)){
  return notice('Не удалось открыть одно изображение. Проверь историю через «Найти изображения в Codex».')
 }
 if(localPicture(t,text)!==m)return
 drafts.delete(t.id)
 $('#input').value=''
 resize();refreshSkillSuggestion();refreshAuto()
 openGenerated(m.generated[0].id)
}
function generatedGallery(m){
 const items=Array.isArray(m?.generated)?m.generated.filter(x=>generatedId(x?.id)):[]
 const warning=m?.imageWarning?'<p class="generated-warning">'+esc(m.imageWarning)+'</p>':''
 return (items.length?'<div class="generated-gallery">'+items.map((x,i)=>`<figure>
 <button type="button" class="generated-preview" data-art="${x.id}" aria-label="Открыть изображение ${i+1}"><span>Загружаю изображение…</span></button>
 <figcaption><span>${icon('image',15)} PNG · ${Number(x.width)} × ${Number(x.height)}</span>
 <button type="button" class="plain" data-save-art="${x.id}">${icon('arrow-down-to-line',15)} Сохранить</button></figcaption></figure>`).join('')+'</div>':'')+warning
}
function artScope(id){
 return {id,cwd:project().cwd,task:task().id}
}
async function loadGenerated(target,scope,full){
 try{
  const data=await invoke('generated_read',{...scope,full})
  if(!target.isConnected)return
  if(typeof data!=='string'||!data.startsWith('data:image/png;base64,'))throw Error()
  const img=new Image()
  img.alt='Сгенерированное изображение'
  img.src=data
  await img.decode()
  if(!target.isConnected)return
  const box=target.closest('.conversation')
  const follow=box&&box.scrollHeight-box.scrollTop-box.clientHeight<60
  target.replaceChildren(img)
  if(follow)box.scrollTop=box.scrollHeight
 }catch{
  target.textContent='Изображение недоступно. Проверь историю Codex.'
 }
}
const artObserver=new IntersectionObserver(entries=>{
 for(const entry of entries)if(entry.isIntersecting){
  const btn=entry.target
  artObserver.unobserve(btn)
  if(btn.isConnected&&task())loadGenerated(btn,artScope(btn.dataset.art),false)
 }
},{rootMargin:'450px'})
function hydrateGenerated(){
 artObserver.disconnect()
 document.querySelectorAll('.generated-preview[data-art]').forEach(btn=>{
  if(!btn.querySelector('img'))artObserver.observe(btn)
 })
 importPictures(project(),task())
}
async function openGenerated(id){
  popup('Изображение','<div class="generated-full">Загружаю…</div><div class="end"><button class="primary" data-save-art="'+id+'">'+icon('arrow-down-to-line')+'Сохранить PNG</button></div>',true)
  modal.classList.add('generated-modal')
  await loadGenerated(modal.querySelector('.generated-full'),artScope(id),true)
}
document.addEventListener('click',async e=>{
 const btn=e.target.closest('button[data-art],button[data-save-art]')
 if(!btn||!task())return
 const id=btn.dataset.art||btn.dataset.saveArt
 if(!generatedId(id))return
 const scope=artScope(id)
 if(btn.dataset.saveArt){
  btn.disabled=true
  try{if(await invoke('generated_save',scope))notice('Изображение сохранено')}
  catch{notice('Не удалось сохранить изображение')}
  finally{btn.disabled=false}
 }else{
  openGenerated(id)
 }
})
async function recoverGenerated(p,t){
 if(!t?.thread||live.has(t.id)||t.remote||t.portable)return
 const thread=t.thread
 const btn=modal.querySelector('[data-do="recover-art"]')
 if(btn){btn.disabled=true;btn.textContent='Проверяю историю Codex…'}
 try{
  const entries=await invoke('generated_recover',{cwd:p.cwd,task:t.id,thread})
  if(task()!==t||t.thread!==thread||live.has(t.id))return
  const known=new Set([t,...t.messages].flatMap(m=>m.generated?.map(x=>x.id)||[]))
  let count=0
  for(const entry of entries){
   const target=t.messages.find(m=>m.role==='assistant'&&m.runId&&m.runId===entry.runId)||t
   for(const x of entry.generated){
    if(known.has(x.id)||!generatedId(x.id))continue
    ;(target.generated??=[]).push(x)
    known.add(x.id);count++
   }
   if(target!==t)delete target.imageWarning
  }
  if(count){phoneMediaChanged(t);await persist();render(true)}
  if(btn?.isConnected)dismiss()
  notice(count?'Восстановлено изображений · '+count:'Новых изображений в этой сессии нет')
 }finally{if(btn?.isConnected){btn.disabled=false;btn.textContent='Найти изображения в Codex'}}
}
