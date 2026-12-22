// An ephemeral command panel shared by local workspaces and SSH profiles.
// No shell is created until an explicit, trusted submit. Neither the command
// history nor the transcript participates in project state or chat context.
function deskTerminal(parent,{prefix,cwd,name,location,current,execute,onHide,onMaximize,onBusy}){
 const remote=!!execute
 const tool=(id,glyph,label)=>`<button type="button" class="term-tool" id="${prefix}-${id}" title="${label}" aria-label="${label}">${icon(glyph,16)}</button>`
 const commandId=remote?'cmd':'command'
 const help=remote?'Запуск в домашней папке пользователя SSH. До 30 секунд, без интерактивного ввода. Для автоподстановки включи sudo в профиле и начни команду с sudo.':'Запуск в выбранной папке с твоими правами. До 5 минут и 256 КБ вывода, без интерактивного ввода.'
 const root=document.createElement('section')
 root.className='term'
 root.setAttribute('aria-label',remote?'Консоль SSH':'Локальная консоль')
 root.innerHTML=`<div class="term-head">
  ${icon('square-terminal',17)}<strong class="cut" id="${prefix}-shell-name"></strong>
  <span class="term-location cut" id="${prefix}-location"></span>
  <div class="term-actions">
   ${tool('search-terminal','search','Найти в консоли ('+(platform==='macOS'?'⌘F':'Ctrl+F')+')')}
   ${tool('history','history','История команд (Ctrl+R)')}
   ${tool('copy','copy','Скопировать последний вывод')}
   ${tool('clear','trash-2','Очистить консоль (Ctrl+L)')}
   ${tool('maximize','maximize','Развернуть консоль')}
   ${tool('hide-terminal','x','Скрыть консоль')}
  </div>
 </div>
 <div class="term-filter term-find" hidden>
  ${icon('search',15)}<input type="text" spellcheck="false" autocomplete="off" maxlength="512" placeholder="Найти в консоли" aria-label="Найти в консоли">
  <span role="status"></span>${tool('find-prev','arrow-up','Предыдущее совпадение')}${tool('find-next','arrow-down','Следующее совпадение')}${tool('find-close','x','Закрыть поиск')}
 </div>
 <div class="term-screen">
  <div class="term-log" id="${prefix}-output" tabindex="0" role="region" aria-label="Вывод консоли"></div>
  <div class="term-entry">
   ${tool('tail','arrow-down','К последней строке')}
   <label class="term-prompt" for="${prefix}-${commandId}"><span class="cut"></span>${icon('chevron-right',17)}</label>
   <textarea rows="1" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"
    aria-label="${remote?'Команда SSH':'Команда'}" placeholder="${remote?'Команда SSH':'Введи команду'}"
    id="${prefix}-${commandId}" title="Enter — выполнить, Shift+Enter — новая строка"></textarea>
   ${tool('run','corner-down-left','Выполнить (Enter)')}
   ${remote?'':`<button type="button" class="term-stop" id="${prefix}-stop" title="Остановить (Ctrl+C)" aria-label="Остановить (Ctrl+C)" hidden>${icon('square',12)}<span>Остановить</span></button>`}
  </div>
 </div>
 <div class="term-foot">
  <span class="term-state cut" role="status" id="${prefix}-exit"></span>
  <span class="term-hint cut" title="${help}">${remote?'SSH · из домашней папки':'Каждый запуск в новой оболочке'}</span>
 </div>
 <div class="term-history" id="${prefix}-history-panel" hidden>
  <div class="term-filter">${icon('search',15)}<input type="text" autocomplete="off" spellcheck="false" aria-label="Поиск по истории" placeholder="Поиск по истории">${tool('history-clear','trash-2','Очистить историю команд')}${tool('history-close','x','Закрыть историю')}</div>
  <div class="term-items" aria-label="История команд"></div>
 </div>`
 parent.replaceChildren(root)
 const get=id=>root.querySelector('#'+prefix+'-'+id)
 const input=get(commandId),log=get('output'),status=get('exit'),runButton=get('run'),stopButton=get('stop')
 const picker=get('history-panel'),query=picker.querySelector('input'),items=picker.querySelector('.term-items')
 const prompt=root.querySelector('.term-prompt span')
 const tail=get('tail')
 tail.classList.add('term-tail')
 const history=[]
 let listeners
 let job=null,lastOutput=null,disposed=false,maximized=false,follow=true,index=0,draft=''
 const valid=()=>!disposed&&root.isConnected&&current()
 const folder=path=>remote?(path||'~'):(path||cwd.split(/[\\/]/).filter(Boolean).at(-1)||cwd)
 function scrollOutput(){
  if(follow)log.scrollTop=log.scrollHeight
  tail.hidden=follow||log.scrollHeight<=log.clientHeight
 }
 function update(){
  if(disposed)return
  const path=location(),target=folder(path)
  get('shell-name').textContent=get('shell-name').title=name()
  get('location').textContent=target
  get('location').title=prompt.title=remote?target:[cwd,path].filter(Boolean).join('/')
  prompt.textContent=target.split(/[\\/]/).filter(Boolean).at(-1)||target
  sizeInput()
  scrollOutput()
 }
 function sizeInput(){
  input.style.height='auto'
  input.style.height=input.scrollHeight+'px'
  runButton.disabled=!!job||!input.value.trim()
 }
 function controls(){
  runButton.hidden=!!job&&!remote
  if(stopButton)stopButton.hidden=!job
  get('clear').disabled=!!job||!log.childElementCount
  get('copy').disabled=!lastOutput?.textContent
  get('history').disabled=!history.length
  sizeInput()
 }
 function state(message,type=''){
  status.textContent=status.title=message
  status.dataset.type=type
 }
 function setMaximized(value){
  maximized=value
  const button=get('maximize')
  button.title=value?'Восстановить размер':'Развернуть консоль'
  button.setAttribute('aria-label',button.title)
  button.innerHTML=icon(value?'minimize':'maximize',16)
 }
 function focus(){input.focus({preventScroll:true})}
 function clear(){
  if(job)return
  log.replaceChildren()
  follow=tail.hidden=true
  lastOutput=null
  state('')
  controls()
  focus()
 }
 function choose(text){
  input.value=text
  sizeInput()
  focus()
  input.setSelectionRange(text.length,text.length)
 }
 function recall(step){
  if(index===history.length)draft=input.value
  index=Math.max(0,Math.min(history.length,index+step))
  choose(history[index]??draft)
 }
 function dismiss(){
  listeners?.abort()
  picker.hidden=true
  get('history').setAttribute('aria-expanded','false')
  query.value=''
  items.replaceChildren()
 }
 function filter(){
  const q=query.value.toLowerCase().trim()
  items.replaceChildren()
  for(let i=history.length-1;i>=0;i--){
   if(!history[i].toLowerCase().includes(q))continue
   const button=document.createElement('button')
   button.type='button'
   button.className='cut'
   button.textContent=button.title=history[i]
   button.onclick=e=>{if(e.isTrusted)pick(button)}
   items.append(button)
  }
  if(!items.childElementCount)items.textContent='Нет совпадений'
 }
 function pick(button){
  if(!button)return
  dismiss()
  index=history.length
  choose(button.textContent)
 }
 function openHistory(){
  if(!history.length)return
  if(!picker.hidden){dismiss();focus();return}
  get('history').setAttribute('aria-expanded','true')
  picker.hidden=false
  listeners=new AbortController()
  for(const type of ['pointerdown','focusin'])document.addEventListener(type,outside,{signal:listeners.signal,capture:true})
  filter()
  query.focus()
 }
 // Search the rendered text, including matches split across coloured spans.
 // Highlight one match at a time without rewriting the transcript.
 const findBar=root.querySelector('.term-find'),needle=findBar.querySelector('input'),counter=findBar.querySelector('span')
 let hit=0,highlight
 function unmark(){
  if(!highlight)return
  if(CSS.highlights)CSS.highlights.delete('term-hit')
  else if(window.getSelection().containsNode(highlight.startContainer,true))window.getSelection().removeAllRanges()
  highlight=null
 }
 function closeSearch(){
  findBar.hidden=true
  unmark()
 }
 function search(step=0){
  unmark()
  const found=[]
  if(needle.value){
   const pattern=new RegExp(needle.value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu')
   for(const el of log.querySelectorAll('.term-command,.term-result')){
    for(const match of el.textContent.matchAll(pattern)){
     found.push({el,at:match.index,length:match[0].length})
     if(found.length>2000)break
    }
    if(found.length>2000)break
   }
  }
  const total=found.length
  for(const id of ['find-prev','find-next'])get(id).disabled=!total
  if(!total){counter.textContent=needle.value?'0/0':'';hit=0;return}
  hit=(hit+step+total)%total
  counter.textContent=(hit+1)+'/'+(total>2000?'2000+':total)
  const {el,at,length}=found[hit]
  const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT)
  highlight=document.createRange()
  let base=0
  for(let n=walker.nextNode();n;n=walker.nextNode()){
   if(at>=base&&at<base+n.length)highlight.setStart(n,at-base)
   if(at+length<=base+n.length){highlight.setEnd(n,at+length-base);break}
   base+=n.length
  }
  if(CSS.highlights)CSS.highlights.set('term-hit',new Highlight(highlight))
  else{window.getSelection().removeAllRanges();window.getSelection().addRange(highlight)}
  const rect=highlight.getBoundingClientRect()
  log.scrollTop+=rect.top-log.getBoundingClientRect().top+(rect.height-log.clientHeight)/2
 }
 function openSearch(){
  dismiss()
  findBar.hidden=false
  needle.focus()
  needle.select()
  search()
 }
 needle.oninput=()=>{hit=0;search()}
 // WebKit can blur a field before a toolbar click without focusing the button.
 findBar.onmousedown=e=>{if(e.target.closest('button'))e.preventDefault()}
 findBar.onfocusout=e=>{if(!findBar.contains(e.relatedTarget))closeSearch()}
 async function copy(){
  if(!lastOutput)return
  const node=lastOutput
  try{
   await navigator.clipboard.writeText(node.textContent)
   if(!disposed)notice('Вывод скопирован')
  }catch{
   if(disposed||!node.isConnected)return
   const range=document.createRange()
   range.selectNodeContents(node)
   const selection=window.getSelection()
   selection.removeAllRanges()
   selection.addRange(range)
   notice(document.execCommand('copy')?'Вывод скопирован':'Текст выделен. Скопируй его сочетанием клавиш.')
  }
 }
 async function stop(){
  if(!job||remote||stopButton.disabled)return
  const active=job
  stopButton.disabled=true
  state('Останавливаю…')
  try{await invoke('workbench_stop',{id:active})}
  catch(error){
   if(!disposed&&job===active){state(String(error),'error');stopButton.disabled=false}
  }
 }
 async function run(){
  if(job||!valid()||!input.value.trim())return
  const command=input.value,path=location(),id=crypto.randomUUID()
  const block=document.createElement('div')
  block.className='term-block'
  block.innerHTML=`<div class="term-echo"><span class="term-prompt"><span class="cut"></span>${icon('chevron-right',17)}</span><span class="term-command"></span></div><div class="term-result"></div>`
  block.querySelector('.term-prompt span').textContent=prompt.textContent
  block.querySelector('.term-prompt').title=folder(path)
  block.querySelector('.term-command').textContent=command
  // Bound retained output, including previous remote calls of up to 1 MB.
  while(log.childElementCount>=30||log.textContent.length>262144)log.firstElementChild.remove()
  log.append(block)
  const result=lastOutput=block.querySelector('.term-result')
  let live='',formatted=false
  function paint(text){
   if(disposed||job!==id)return
   terminalText(result,text)
   get('copy').disabled=!result.textContent
   scrollOutput()
  }
  job=id
  follow=true
  dismiss()
  if(history.at(-1)!==command)history.push(command)
  if(history.length>50)history.shift()
  index=history.length
  draft=input.value=''
  if(stopButton)stopButton.disabled=false
  state('Выполняется…','working')
  controls()
  scrollOutput()
  focus()
  const started=performance.now()
  try{
   onBusy?.(true)
   let data
   if(remote){
    const res=await execute(command)
    data={output:res.text,code:0,duration:performance.now()-started}
   }else{
    const events=new window.__TAURI__.core.Channel()
    events.onmessage=chunk=>{
     if(disposed||job!==id)return
     live+=chunk
     // Keep existing plain text selectable while the process streams output.
     // Escape sequences may straddle chunks and carry colours across lines.
     formatted||=/[\x1b\r]/.test(chunk)
     if(formatted)paint(live)
     else{
      result.append(chunk)
      get('copy').disabled=!live
      scrollOutput()
     }
    }
    data=await invoke('workbench_run',{cwd,path,command,id,events})
   }
   if(disposed)return
   if(data.output!==live)paint(data.output)
   const reason={stopped:'Остановлено',timeout:'Истекло время',limit:'Достигнут лимит вывода'}[data.reason]
   const label=reason||(remote?'Выполнено':'Код выхода '+(data.code??'—'))
   const duration=data.duration<1000?Math.round(data.duration)+' мс':(data.duration/1000).toLocaleString('ru',{maximumFractionDigits:2})+' с'
   const type=reason||data.code!==0?'error':'success'
   block.dataset.type=type
   block.querySelector('.term-echo').title=label+' · '+duration
   if(type==='error')block.querySelector('.term-prompt .icon').outerHTML=icon('circle-x',16)
   state(label+' · '+duration,type)
  }catch(error){
   if(disposed)return
   block.dataset.type='error'
   block.querySelector('.term-prompt .icon').outerHTML=icon('circle-x',16)
   paint(String(error))
   state(remote?'Ошибка SSH':'Ошибка запуска','error')
  }finally{
   job=null
   if(!disposed){controls();if(!findBar.hidden)search();onBusy?.(false)}
  }
 }
 const actions={
  run,stop,clear,copy,history:openHistory,
  'search-terminal':openSearch,'find-close':()=>{closeSearch();focus()},
  'find-prev':()=>search(-1),'find-next':()=>search(1),
  tail:()=>{follow=true;scrollOutput();focus()},
  'history-clear':()=>{history.length=index=0;draft='';dismiss();controls();focus()},
  'history-close':()=>{dismiss();focus()},
  maximize:()=>onMaximize?.(!maximized),
  'hide-terminal':()=>{dismiss();onHide?.()}
 }
 get('history').setAttribute('aria-controls',picker.id)
 get('history').setAttribute('aria-expanded','false')
 root.addEventListener('click',e=>{
  if(!e.isTrusted||disposed)return
  const button=e.target.closest('button')
  if(button){actions[button.id.slice(prefix.length+1)]?.();return}
  if(e.target.closest('.term-screen')&&e.target!==input&&window.getSelection().isCollapsed)focus()
 })
 function outside(e){
  if(!picker.hidden&&!picker.contains(e.target)&&!get('history').contains(e.target))dismiss()
 }
 query.oninput=filter
 input.oninput=()=>{index=history.length;sizeInput()}
 root.addEventListener('keydown',e=>{
  if(!e.isTrusted||disposed||e.isComposing)return
  if((e.ctrlKey||e.metaKey)&&e.code==='KeyF'){
   e.preventDefault();openSearch();return
  }
  if(!findBar.hidden){
   if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closeSearch();focus()}
   if(e.key==='Enter'&&e.target===needle){e.preventDefault();search(e.shiftKey?-1:1)}
   return
  }
  if(!picker.hidden){
   if(e.ctrlKey&&e.code==='KeyR'){e.preventDefault();dismiss();focus();return}
   if(e.key==='Escape'){e.preventDefault();e.stopPropagation();dismiss();focus();return}
   if(e.key==='Enter'&&e.target===query){e.preventDefault();pick(items.firstElementChild);return}
   if(['ArrowUp','ArrowDown'].includes(e.key)){
    e.preventDefault()
    const next=e.key==='ArrowDown'?(e.target===query?items.firstElementChild:e.target.nextElementSibling):e.target.previousElementSibling
    if(e.target===query&&e.key==='ArrowUp')items.lastElementChild?.focus()
    else if(next?.matches('button'))next.focus()
    else query.focus()
   }
   return
  }
  if(e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey){
   if(e.code==='KeyC'&&job&&!remote&&window.getSelection().isCollapsed&&
    (e.target!==input||input.selectionStart===input.selectionEnd)){e.preventDefault();stop();return}
   if(e.code==='KeyL'){e.preventDefault();clear();return}
   if(e.code==='KeyR'){e.preventDefault();if(!e.repeat)openHistory();return}
  }
  if(e.target!==input||e.altKey||e.shiftKey||e.ctrlKey||e.metaKey)return
  if(e.key==='Enter'){e.preventDefault();if(!e.repeat)run();return}
  if(input.selectionStart!==input.selectionEnd)return
  if(e.key==='ArrowUp'&&!input.value.slice(0,input.selectionStart).includes('\n')){e.preventDefault();recall(-1)}
  if(e.key==='ArrowDown'&&!input.value.slice(input.selectionEnd).includes('\n')){e.preventDefault();recall(1)}
 })
 log.onscroll=()=>{follow=log.scrollHeight-log.scrollTop-log.clientHeight<8;tail.hidden=follow}
 const observer=new ResizeObserver(update)
 observer.observe(root)
 controls()
 update()
 function destroy(){
  if(disposed)return
  disposed=true
  dismiss()
  closeSearch()
  observer.disconnect()
  if(job&&!remote)stop()
  history.length=0
  draft=input.value=''
  root.remove()
  log.replaceChildren()
  lastOutput=null
 }
 return {focus,running:()=>!!job,setMaximized,update,destroy}
}

// Only SGR colours from the local palette and emphasis are interpreted.
// Output is always inserted as text. No HTML, OSC links or clipboard commands.
function terminalText(node,raw){
 const text=String(raw??'').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g,'').replace(/\r\n/g,'\n').replace(/\r/g,'\n')
 const codes=/\x1b\[([0-9;?]*)[ -/]*([@-~])/g
 let color='',bold=false,at=0,count=0
 const fragment=document.createDocumentFragment()
 function put(value){
  if(!value)return
  if(!color&&!bold){fragment.append(value);return}
  const part=document.createElement('span')
  part.textContent=value
  part.className=(bold?'term-bold ':'')+color
  fragment.append(part)
 }
 for(const match of text.matchAll(codes)){
  if(++count>512){node.textContent=text.replace(codes,'');return}
  put(text.slice(at,match.index))
  at=match.index+match[0].length
  if(match[2]!=='m'||match[1].length>64)continue
  const params=match[1].split(';').map(Number)
  for(const n of params){
   if(n===0){color='';bold=false}
   else if(n===1)bold=true
   else if(n===22)bold=false
   else if(n===39)color=''
   else if((n>=30&&n<=37)||(n>=90&&n<=97))color='term-c'+n%10
   else if(n===38||n===48)break
  }
 }
 put(text.slice(at))
 node.replaceChildren(fragment)
}
