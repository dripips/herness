// Paths in a document are resolved inside the project, never against the
// application URL. The Rust host checks each path component again on disk.
function deskRelative(base,raw){
 if(!raw||/^[\\/]{2}|[\\:]/.test(raw))return ''
 const parts=raw.startsWith('/')?[]:base.split('/').slice(0,-1)
 try{
  for(const item of raw.split(/[?#]/,1)[0].split('/')){
   const name=decodeURIComponent(item)
   if(!name||name==='.')continue
   if(name==='..'){if(!parts.length)return '';parts.pop();continue}
   if(/[/:\\\x00-\x1f]/.test(name))return ''
   parts.push(name)
  }
 }catch{return ''}
 return parts.join('/')
}
function deskPreviewAssets(io,valid,cssDraft){
 const cache=new Map()
 let bytes=0
 const raster=/^data:image\/(?:jpeg|png|gif|webp);base64,[a-z0-9+/=]+$/i
 async function resource(path){
  if(cache.has(path))return cache.get(path)
  if(!io||!valid()||cache.size>=40||bytes>=12*1024*1024)return
  cache.set(path,null)
  try{
   const asset=await io({op:'preview',path})
   bytes+=(asset.text||asset.data||'').length
   if(bytes<=12*1024*1024&&valid()){cache.set(path,asset);return asset}
  }catch{} // Missing or inaccessible resources never prevent reading the text.
 }
 return {
  async image(raw,base){
   if(!raw)return ''
   if(raster.test(raw))return raw
   const path=deskRelative(base,raw.trim())
   if(!/\.(png|jpe?g|gif|webp)$/i.test(path))return ''
   const value=(await resource(path))?.data
   return value&&raster.test(value)?value:''
  },
  async style(raw,base){
   if(!raw)return
   const path=deskRelative(base,raw.trim())
   if(!/\.css$/i.test(path)||!io)return
   const text=cssDraft(path)??(await resource(path))?.text
   if(typeof text==='string')return {text,path}
  }
 }
}

function deskPreview({root,get,remote,io,cssDraft,current,open,keys,focusEditor,report,wrapCode}){
 const host=root.querySelector('.desk-preview'),area=root.querySelector('.desk-panes')
 const modes=root.querySelector('.desk-modes'),code=root.querySelector('.desk-code')
 const note=root.querySelector('.desk-preview-note')
 let file,kind,mode,revision=0,timer,surface,frame,frameDoc,scrollEl,assets
 const divider=area.querySelector('.desk-preview-divider')
 function resize(percent){
  const n=Math.max(30,Math.min(70,Math.round(percent)))
  area.style.setProperty('--source-width',n+'%')
  divider.setAttribute('aria-valuenow',String(n))
  divider.setAttribute('aria-valuetext',n+'%')
 }
 divider.onpointerdown=e=>{
  if(e.button!==0)return
  e.preventDefault()
  const bounds=area.getBoundingClientRect()
  divider.setPointerCapture(e.pointerId)
  divider.onpointermove=event=>resize(100*(event.clientX-bounds.left)/bounds.width)
 }
 divider.onlostpointercapture=()=>{divider.onpointermove=null}
 divider.ondblclick=()=>resize(50)
 divider.onkeydown=e=>{
  const n=Number(divider.getAttribute('aria-valuenow'))
  const next={ArrowLeft:n-5,ArrowRight:n+5,Home:30,End:70}[e.key]
  if(next!=null){e.preventDefault();resize(next)}
 }
 function keep(){
  if(file&&scrollEl?.clientHeight)file.previewScroll=scrollEl.scrollTop
 }
 function clear(){
  keep()
  clearTimeout(timer)
  revision++
  host.replaceChildren()
  host.removeAttribute('aria-busy')
  surface=frame=frameDoc=scrollEl=assets=null
 }
 function anchor(id){
  const tree=frameDoc||surface
  if(!tree)return
  if(!id){if(scrollEl)scrollEl.scrollTop=0;return}
  const item=tree.getElementById(id)||tree.getElementById(id.toLowerCase())
  if(item)item.scrollIntoView({block:'start'})
  else report('Раздел не найден в документе.')
 }
 async function follow(raw){
  const [url,frag]=raw.trim().split('#')
  let id
  try{id=decodeURIComponent(frag||'')}catch{return}
  if(!url)return anchor(id)
  if(/^https?:\/\//i.test(url)){
   try{await navigator.clipboard.writeText(raw);notice('Адрес ссылки скопирован')}
   catch{report(raw)}
   return
  }
  const path=deskRelative(file.path,url)
  if(!remote&&path&&['Markdown','HTML'].includes(deskType(path))){
   if(path===file.path)return anchor(id)
   return open(path,id)
  }
  report(remote?'Открой связанный файл в проводнике сервера.':'Ссылка недоступна в просмотре проекта.')
 }
 function wire(tree){
  tree.addEventListener('click',async e=>{
   if(!e.isTrusted||!current()||area.closest('[inert]'))return
   const copy=e.target.closest('[data-preview-copy]')
   if(copy&&tree===surface){
    const text=copy.closest('pre').querySelector('code').textContent
    try{await navigator.clipboard.writeText(text);notice('Код скопирован')}
    catch{report('Не удалось скопировать код.')}
   }
   const link=e.target.closest('a[data-preview-href]')
   if(link){e.preventDefault();follow(link.dataset.previewHref)}
  })
  tree.addEventListener('keydown',e=>{
   if(area.closest('[inert]'))return
   if(e.key==='Enter'&&e.target.matches?.('a[data-preview-href]')&&e.isTrusted&&current()){
    e.preventDefault();follow(e.target.dataset.previewHref)
   }else if(tree===frameDoc&&e.key==='Escape'){
    e.preventDefault();host.focus()
   }else if(tree===frameDoc)keys(e)
  })
 }
 function restore(){
  if(!scrollEl||!file)return
  scrollEl.scrollTop=file.previewScroll||0
  if(file.fragment){anchor(file.fragment);delete file.fragment}
 }
 async function draw(){
  if(!file||mode==='code'||!current())return
  const ticket=++revision,valid=()=>ticket===revision&&current()
  host.setAttribute('aria-busy','true')
  try{
   if(kind==='HTML'){
    if(!frameDoc)return
    const render=await renderDeskHtml(file.text,file.path,assets)
    if(!valid())return
    keep()
    render(frameDoc)
    scrollEl=frameDoc.scrollingElement
   }else{
    const article=renderDeskMarkdown(file.text)
    for(const img of article.querySelectorAll('img[data-preview-src]')){
     const raw=img.dataset.previewSrc,data=await assets.image(raw,file.path)
     if(!valid())return
     if(data)img.src=data
     else{
      const alt=document.createElement('span')
      alt.className='md-missing-image';alt.textContent=img.alt||deskBase(raw).slice(0,100)
      alt.title='Изображение недоступно';img.replaceWith(alt)
     }
    }
    if(!valid())return
    keep()
    const style=document.createElement('style')
    style.textContent=deskMarkdownStyles
    surface.replaceChildren(style,article)
    scrollEl=host
   }
   const tree=frameDoc||surface
   for(const link of tree.querySelectorAll('a[data-preview-href]')){
    if(/^https?:\/\//i.test(link.dataset.previewHref))link.title='Скопировать адрес · '+link.dataset.previewHref
   }
   restore()
   const images=[...tree.querySelectorAll('img[src]')].filter(el=>!el.complete)
   if(images.length&&file.previewScroll){
    const initial=scrollEl.scrollTop
    Promise.allSettled(images.map(img=>img.decode())).then(()=>{
     if(valid()&&scrollEl.scrollTop===initial)restore()
    })
   }
  }catch{
   if(valid())report('Не удалось показать документ. Исходный текст доступен в режиме «Код».')
  }finally{if(valid())host.removeAttribute('aria-busy')}
 }
 function mount(){
  if(!file||mode==='code')return
  const doc=file
  assets=deskPreviewAssets(remote?null:io,()=>file===doc&&current()&&mode!=='code',cssDraft)
  if(kind==='HTML'){
   frame=createDeskFrame(host,doc=>{
    if(doc!==frame?.contentDocument)return
    frameDoc=doc
    wire(doc)
    draw()
   })
  }else{
   const page=document.createElement('div')
   surface=page.attachShadow({mode:'open'})
   wire(surface)
   host.replaceChildren(page)
   draw()
  }
 }
 function change(next,focus=true){
  if(!kind)next='code'
  if(mode===next&&!focus)return
  const previous=mode
  if(next==='code'&&previous!=='code')clear()
  mode=next
  if(file)file.previewMode=mode
  modes.hidden=!kind
  for(const button of modes.querySelectorAll('[data-mode]'))button.setAttribute('aria-pressed',String(button.dataset.mode===mode))
  area.dataset.mode=mode
  wrapCode()
  code.hidden=get('wrap').hidden=get('position').hidden=mode==='preview'
  get('find').title=mode==='preview'?'Найти в исходном коде':get('find').getAttribute('aria-label')
  host.hidden=mode==='code'
  note.hidden=mode==='code'||kind!=='HTML'
  if(!host.hidden){
   if(!frame&&!surface)mount()
   else if(file.fragment){anchor(file.fragment);delete file.fragment}
  }
  if(focus)focusEditor()
 }
 modes.onclick=e=>{
  const button=e.target.closest('[data-mode]')
  if(button&&e.isTrusted&&current())change(button.dataset.mode)
 }
 return {
  select(doc){
   if(file===doc)return
   clear()
   file=doc
   kind=doc&&['Markdown','HTML'].includes(deskType(doc.path))?deskType(doc.path):null
   mode=null
   change(doc?.previewMode||'preview',false)
  },
  update(){
   if(mode==='code')return
   revision++
   clearTimeout(timer)
   timer=setTimeout(draw,160)
  },
  toggle(){
   if(!kind)return false
   change(mode==='preview'?'code':'preview')
   return true
  },
  showFragment(id){
   if(!kind)return
   file.fragment=id
   if(mode==='code')change('preview')
   else if(scrollEl){anchor(id);delete file.fragment}
  },
  focus(){
   if(mode!=='preview')return false
   host.focus({preventScroll:true})
   return true
  },
  revealCode(){if(mode==='preview')change('split',false)},
  suspend:clear,resume:mount,destroy:clear
 }
}
