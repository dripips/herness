// File names only. Reading contents is always an explicit action.
const deskBase=path=>path.split('/').at(-1)
const deskParent=path=>path.slice(0,Math.max(0,path.lastIndexOf('/')))||(path.startsWith('/')?'/':'')
const deskJoin=(dir,name)=>(dir?dir.replace(/\/$/,'')+'/':'')+name
function deskType(path){
 const ext=deskBase(path).toLowerCase().split('.').at(-1)
 return ({ts:'TypeScript',tsx:'TSX',js:'JavaScript',mjs:'JavaScript',cjs:'JavaScript',jsx:'JSX',py:'Python',rs:'Rust',css:'CSS',scss:'SCSS',html:'HTML',htm:'HTML',md:'Markdown',markdown:'Markdown',mdx:'Markdown',json:'JSON',toml:'TOML',yml:'YAML',yaml:'YAML',sql:'SQL',sh:'Shell',ps1:'PowerShell',go:'Go',php:'PHP',dart:'Dart',xml:'XML',vue:'Vue',java:'Java',rb:'Ruby',swift:'Swift',kt:'Kotlin'})[ext]||'Текст'
}
function deskIcon(path){
 const type=deskType(path)
 const [glyph,color]=type==='Текст'?['file-text','neutral']:type==='Markdown'?['book-open','blue']:
  ['JSON','YAML','TOML'].includes(type)?['braces','gold']:['HTML','Rust'].includes(type)?['code-xml','orange']:
  ['CSS','SCSS','PHP'].includes(type)?['file-type','purple']:['TypeScript','TSX','Python','Go','Dart'].includes(type)?['file-code-2','blue']:
  ['Shell','PowerShell'].includes(type)?['square-terminal','green']:['JavaScript','JSX'].includes(type)?['file-code-2','gold']:['file-code-2','green']
 return `<span class="desk-kind kind-${color}">${icon(glyph,16)}</span>`
}
function deskExplorer(el,{remote,prefix,title,dir,io,current,report,open,folderChanged,terminal,canRoot,showRoot}){
 const top=remote?dir.replace(/\/+$/,'')||'/':''
 let root=top,folder=top,selected=null,items=[],shell=platform==='Windows'?'PowerShell':'zsh',epoch=0
 const cache=new Map(),expanded=new Set(),pending=new Map()
 const button=(action,glyph,label)=>`<button type="button" class="desk-icon" id="${prefix}-${action}" title="${label}" aria-label="${label}">${icon(glyph,16)}</button>`
 el.innerHTML=`<div class="explorer-head"><strong>Файлы</strong>
  ${remote?button('up','arrow-up','На уровень выше'):''}
  ${button('fold','chevrons-down-up','Свернуть папки')}${button('refresh','refresh-cw','Обновить файлы')}</div>
  ${remote?`<div class="desk-path">
   <input id="srv-path" aria-label="Путь на сервере" placeholder="/путь/к/файлу" spellcheck="false" autocomplete="off">
   ${button('browse','folder-open','Открыть папку')+button('read','file-text','Открыть файл')}
  </div>`:''}
  <label class="desk-filter">${icon('search',15)}<input type="search" id="${prefix}-filter" placeholder="Фильтр файлов" aria-label="Фильтр файлов" autocomplete="off" spellcheck="false"></label>
  <div class="desk-tree" role="tree" id="${prefix}-list" aria-label="${remote?'Файлы сервера':'Файлы проекта'}"></div>
  <div class="desk-place">${remote?button('home','house','Начальная папка'):icon('folder-open',15)}<span class="cut"></span>
  ${canRoot?`<button type="button" id="srv-root" title="Прочитать файл от root">${icon('lock',13)}От root</button>`:''}
  ${!remote?button('here','square-terminal','Открыть терминал в этой папке'):''}</div>`
 const get=id=>el.querySelector('#'+prefix+'-'+id)
 const filter=get('filter'),list=get('list'),pathField=get('path')
 const order=new Intl.Collator('ru',{numeric:true,sensitivity:'base'})
 function location(next){
  folder=next
  const label=el.querySelector('.desk-place span.cut')
  label.textContent=label.title=folder||title
  folderChanged()
 }
 function redraw(focusPath){
  const needle=filter.value.trim().toLowerCase(),out=[]
  items=[]
  const visit=(path,depth)=>{
   const data=cache.get(path)
   if(!data){
    if(pending.has(path))out.push('<small>Загрузка…</small>')
    return
   }
   for(const entry of data.files){
    const target=deskJoin(path,entry.name),isOpen=entry.dir&&expanded.has(target)
    if(!needle||entry.name.toLowerCase().includes(needle)){
     const i=items.push({...entry,path:target,parent:path})-1
     const focus=selected===target||(!selected&&folder===target)
     const type=entry.dir?icon(isOpen?'folder-open':'folder',16):deskIcon(entry.name)
     const detail=entry.size!=null&&!entry.dir?' · '+Math.ceil(entry.size/1024)+' КБ':''
     out.push(`<div class="desk-node" style="--level:${needle?0:Math.min(depth,10)}">
      <button type="button" role="treeitem" class="${remote?'srv-name ':''}${entry.dir?'is-dir':''}" data-node="${i}"
       aria-level="${needle?1:depth+1}" aria-selected="${focus}" ${entry.dir?'aria-expanded="'+isOpen+'"':''}
       tabindex="-1" title="${esc(target+detail)}"><span class="desk-caret">${entry.dir?icon(isOpen?'chevron-down':'chevron-right',14):''}</span>
       ${type}<span class="cut">${esc(entry.name)}</span></button>
      ${entry.unknown?`<button type="button" class="desk-icon" data-folder="${i}" aria-label="Перейти в папку ${esc(entry.name)}" title="Открыть как папку">${icon('folder-open',15)}</button>`:''}</div>`)
    }
    if(isOpen)visit(target,depth+1)
   }
   if(!needle&&!data.files.length)out.push('<small>Папка пуста</small>')
   if(data.truncated)out.push('<small>Показаны первые 2 000 записей</small>')
  }
  visit(root,0)
  list.innerHTML=out.join('')||(needle?'<small>Нет совпадений</small>':'')
  const target=list.querySelector('[data-node="'+items.findIndex(i=>i.path===focusPath)+'"]')||list.querySelector('[aria-selected=true]')||list.querySelector('[data-node]')
  if(target){
   target.tabIndex=0
   if(focusPath!=null)target.focus({preventScroll:true})
  }
  if(remote)get('up').disabled=root==='/'
 }
 async function load(path,focus=false){
  if(pending.has(path))return pending.get(path)
  const generation=epoch
  const request=Promise.resolve().then(()=>io({op:'list',path})).then(data=>{
   if(epoch!==generation)return
   if(data.shell)shell=data.shell
   const dirs=new Set(data.dirs||[])
   const files=remote?data.names.map(name=>({name,dir:dirs.has(name),unknown:!Array.isArray(data.dirs)})):data.files
   files.sort((a,b)=>Number(!!b.dir)-Number(!!a.dir)||order.compare(a.name,b.name))
   cache.set(path,{files,truncated:data.truncated})
   if(path===folder)folderChanged()
  }).catch(e=>{
   if(current()&&epoch===generation){expanded.delete(path);report(String(e))}
  }).finally(()=>{
   if(epoch===generation){
    pending.delete(path)
    redraw(focus&&list.contains(document.activeElement)?path:null)
   }
  })
  pending.set(path,request)
  redraw(focus?path:null)
  return request
 }
 function browse(path){
  if(!current())return
  root=remote?path.replace(/\/+$/,'')||'/':''
  epoch++;pending.clear();expanded.clear();cache.clear()
  if(remote)pathField.value=root
  filter.value=''
  location(root);report('');load(root)
 }
 function toggle(entry){
  if(!current())return
  const path=entry.path
  if(expanded.has(path)){expanded.delete(path);location(entry.parent)}
  else{
   expanded.add(path);location(path)
   if(!cache.has(path))load(path,true)
  }
  if(remote)pathField.value=folder
  redraw(path)
 }
 function activate(entry){
  if(!entry)return
  if(entry.dir)toggle(entry)
  else{
   if(remote)pathField.value=entry.path
   open(entry.path,false)
  }
 }
 function filterTree(){redraw()}
 filter.oninput=filterTree
 filter.onkeydown=e=>{
  if(e.key==='Enter'){e.preventDefault();activate(items[0])}
  if(e.key==='ArrowDown'){e.preventDefault();list.querySelector('[data-node]')?.focus()}
  if(e.key==='Escape'&&filter.value){e.preventDefault();filter.value='';redraw()}
 }
 list.onclick=e=>{
  const button=e.target.closest('button')
  if(!e.isTrusted||!button||!current())return
  if(button.dataset.folder!=null)browse(items[+button.dataset.folder].path)
  else activate(items[+button.dataset.node])
 }
 list.onkeydown=e=>{
  if(!e.isTrusted||!current()||e.target.dataset.node==null)return
  const i=+e.target.dataset.node,entry=items[i]
  let next=i
  switch(e.key){
   case 'ArrowDown':next++;break
   case 'ArrowUp':next--;break
   case 'Home':next=0;break
   case 'End':next=items.length-1;break
   case 'ArrowRight':
    if(!entry.dir)return
    if(!expanded.has(entry.path)){e.preventDefault();toggle(entry);return}
    if(items[i+1]?.parent===entry.path)next++
    break
   case 'ArrowLeft':
    if(entry.dir&&expanded.has(entry.path)){e.preventDefault();toggle(entry);return}
    next=items.findIndex(row=>row.path===entry.parent);break
   default:return
  }
  e.preventDefault()
  const b=list.querySelector('[data-node="'+next+'"]')
  if(b){e.target.tabIndex=-1;b.tabIndex=0;b.focus()}
 }
 get('fold').onclick=()=>{expanded.clear();location(root);redraw()}
 get('refresh').onclick=()=>{
  report('')
  const visible=[root,...expanded].filter(path=>path===root||items.some(x=>x.path===path))
  const refresh=async()=>{
   const generation=epoch
   for(const path of visible){
    if(!current()||epoch!==generation)break
    await load(path)
   }
  }
  refresh()
 }
 if(remote){
  const path=()=>pathField.value.trim()
  pathField.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();if(e.shiftKey||path().endsWith('/'))browse(path());else open(path(),false)}}
  get('browse').onclick=()=>browse(path())
  get('up').onclick=()=>browse(deskParent(root))
  get('home').onclick=()=>browse(top)
  get('read').onclick=()=>open(path(),false)
  if(canRoot)get('root').onclick=e=>{if(e.isTrusted)showRoot(path())}
 }else get('here').onclick=()=>terminal(true)
 browse(top)
 return {
  location:()=>folder,shell:()=>shell,focus:()=>{filter.focus();filter.select()},
  select(file){
   selected=file
   if(remote&&file)pathField.value=file
   if(file)location(deskParent(file))
   redraw()
  },
  async reveal(file){
   filter.value=''
   const generation=epoch
   let parent=root
   for(const name of file.split('/').slice(0,-1)){
    if(!current()||generation!==epoch)return
    parent=deskJoin(parent,name)
    expanded.add(parent)
    if(!cache.has(parent))await load(parent)
   }
   if(current()&&generation===epoch){
    redraw()
    list.querySelector('[aria-selected=true]')?.scrollIntoView({block:'nearest'})
   }
  },
  visible:()=>items.filter(x=>!x.dir).map(x=>x.path),
  dispose(){epoch++;pending.clear();cache.clear()}
 }
}
