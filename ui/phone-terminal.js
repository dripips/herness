// Manual commands from an explicitly trusted device. A paired project
// can have a local terminal and a separate SSH terminal permission.
// Only desktop-generated command IDs ever reach workbench_stop.
const phoneCommands=new Map()
const termDenied='Консоль недоступна. Проверь «Проекты и права» и обнови список серверов.'
const phoneShellAllowed=(g,profile)=>linkConsoleGranted(g,!!profile)&&
 (!profile||profile.protocol==='ssh'&&phoneProfile(profile))
function terminalCurrent(j){
 return trusted(j.peer)&&j.peer.session===j.session&&grantFor(j.peer,j.g.key)===j.g&&
  folderFor(j.g.pid)===j.p&&j.p.cwd===j.cwd&&phoneShellAllowed(j.g,j.profile)&&
  (!j.profile||j.p.servers?.includes(j.profile)&&phoneDesks.get(j.g)?.profiles.get(j.server)===j.profile&&
    j.binding===JSON.stringify([j.profile.user,j.profile.host,j.profile.port]))
}
function closePhoneTerminal(j){
 phoneCommands.delete(j.id)
 j.text=''
 if(!j.done&&!j.profile)invoke('workbench_stop',{id:j.nativeId}).catch(()=>{})
}
function releasePhoneTerminals(peer,key){
 for(const j of phonePtys.values())if(j.peer===peer&&(!key||j.g.key===key))closePhonePty(j)
 for(const j of phoneCommands.values())if(j.peer===peer&&(!key||j.g.key===key))closePhoneTerminal(j)
}
function trimPhoneTerminals(){
 for(const j of phonePtys.values())if(!terminalCurrent(j)||!linkFresh(j.at,120000))closePhonePty(j)
 for(const j of phoneCommands.values())if(!terminalCurrent(j)||!linkFresh(j.at,120000))closePhoneTerminal(j)
}
setInterval(trimPhoneTerminals,5000)

async function runPhoneTerminal(j,command){
 const {cwd,profile}=j
 const current=()=>phoneCommands.get(j.id)===j&&terminalCurrent(j)
 try{
  if(!current())return
  if(profile){
   // The device selects a server handle, never connection parameters,
   // an account override, or a saved credential for the desktop terminal.
   const response=await invoke('server_io',{cwd,profile:phoneServerProfile(profile),action:{op:'exec',text:command}})
   if(current()){j.text=response.text;j.exit=0}
  }else{
   const events=new window.__TAURI__.core.Channel()
   events.onmessage=chunk=>{
    if(current()&&!j.done&&typeof chunk==='string')j.text+=chunk
   }
   const result=await invoke('workbench_run',{cwd,path:'',command,id:j.nativeId,events})
   if(!current())return
   if(typeof result.output==='string')j.text=result.output
   j.exit=result.code??null
   j.error=({stopped:'Остановлено',timeout:'Истекло время',limit:'Достигнут лимит вывода'})[result.reason]
  }
 }catch{
  j.error=profile?'Не удалось выполнить команду SSH. Проверь доступ и состояние сервера.':'Не удалось запустить команду. Проверь, свободна ли консоль компьютера.'
 }finally{
  j.done=true
  if(!current())closePhoneTerminal(j)
 }
}
async function companionTerminal(p,g,peer,m,valid){
 const q=m.params
 if(!q||!valid())throw Error(termDenied)
 trimPhoneTerminals()
 if(m.action==='termStart'){
  const profile=q.server==null?null:phoneDesks.get(g)?.profiles.get(q.server)
  if(q.server!=null&&(!linkKey(q.server)||!profile||!p.servers?.includes(profile))||
     q.confirmed!==true||!phoneShellAllowed(g,profile)||computerRun())throw Error(termDenied)
  if(!linkString(q.command,8192)||new TextEncoder().encode(q.command).length>8192)throw Error('Введи команду до 8192 байт.')
  for(const other of phoneCommands.values()){
   if(other.g!==g||other.profile!==profile)continue
   if(!other.done)throw Error('Дождись завершения текущей команды.')
   closePhoneTerminal(other)
  }
  if(phoneCommands.size>=24)throw Error('Слишком много открытых консолей. Закрой предыдущую.')
  const j={id:linkNonce(),nativeId:crypto.randomUUID(),g,peer,session:peer.session,p,cwd:p.cwd,server:q.server,profile,
   binding:profile?JSON.stringify([profile.user,profile.host,profile.port]):'',at:linkNow(),text:'',done:false,exit:null}
  phoneCommands.set(j.id,j)
  notice('Команда с телефона · '+peer.name+' · '+(profile?profile.name:p.name))
  runPhoneTerminal(j,q.command)
  return {id:j.id}
 }
 const j=linkKey(q.id)&&phoneCommands.get(q.id)
 if(!j||j.g!==g||j.peer!==peer||!terminalCurrent(j))throw Error(termDenied)
 j.at=linkNow()
 if(m.action==='termStop'){
  if(j.profile)throw Error('Команда SSH завершится на сервере.')
  if(!j.done)await invoke('workbench_stop',{id:j.nativeId})
  return {ok:true}
 }
 const offset=q.offset
 if(!Number.isSafeInteger(offset)||offset<0||offset>j.text.length)throw Error('Проверь позицию вывода консоли.')
 // Stay within the encrypted message budget even for escaped control characters.
 const text=j.text.slice(offset,offset+12000).replace(/[\uD800-\uDBFF]$/,'')
 const next=offset+text.length,done=j.done&&next===j.text.length
 return {text,next,done,exit:done?j.exit:null,...(done&&j.error?{error:j.error}:{})}
}

// A PTY belongs to the exact device session, project grant and SSH binding.
// Persist only the opening request ID. Input and output never enter the DB.
const phonePtys=new Map()
function closePhonePty(j){
 if(!phonePtys.delete(j.id))return
 return invoke('pty_stop',{id:j.id,grant:j.grant}).catch(()=>{})
}
function phoneDimensions({cols,rows}){
 if(!Number.isInteger(cols)||cols<10||cols>500||!Number.isInteger(rows)||rows<3||rows>200)
  throw Error('Проверь размер терминала.')
 return {cols,rows}
}
async function companionPty(p,g,peer,m,valid){
 const q=m.params
 if(!q||!valid())throw Error(termDenied)
 trimPhoneTerminals()
 if(m.action==='ptyOpen'){
  const profile=q.server==null?null:phoneDesks.get(g)?.profiles.get(q.server)
  if(q.confirmed!==true||computerRun()||!phoneShellAllowed(g,profile)||
     q.server!=null&&(!linkKey(q.server)||!profile||!p.servers?.includes(profile)))throw Error(termDenied)
  const grant={peer:peer.id,session:peer.session,key:g.key}
  const j={g,peer,grant,p,cwd:p.cwd,server:q.server,profile,session:peer.session,seq:0,at:linkNow(),
   binding:profile?JSON.stringify([profile.user,profile.host,profile.port]):''}
  const target=profile&&phoneServerProfile(profile)
  if(target)delete target.agents
  const {id}=await invoke('pty_open',{cwd:j.cwd,grant,profile:target,...phoneDimensions(q)})
  if(!linkKey(id))throw Error(termDenied)
  j.id=id
  phonePtys.set(id,j)
  if(!valid()||!terminalCurrent(j)){await closePhonePty(j);throw Error(termDenied)}
  notice('Терминал с телефона · '+peer.name+' · '+(profile?profile.name:p.name))
  return {id}
 }
 const j=linkKey(q.id)&&phonePtys.get(q.id)
 if(!j||j.g!==g||j.peer!==peer||!terminalCurrent(j))throw Error(termDenied)
 const ref={id:j.id,grant:j.grant}
 if(m.action==='ptyStop'){
  await closePhonePty(j)
  return {ok:true}
 }
 if(m.action==='ptyResize'){
  await invoke('pty_resize',{...ref,...phoneDimensions(q)})
  return {ok:true}
 }
 if(m.action==='ptyWrite'){
  // An old packet (including a retry after a lost receipt) cannot type twice.
  if(!Number.isSafeInteger(q.seq)||q.seq!==j.seq||j.writing||
     typeof q.text!=='string'||!q.text.length||new TextEncoder().encode(q.text).length>8192)
   throw Error('Порядок ввода нарушен. Проверь терминал перед продолжением.')
  j.writing=true
  try{
   await invoke('pty_write',{...ref,text:q.text})
   return {ok:true,next:++j.seq}
  }finally{j.writing=false}
 }
 if(m.action!=='ptyRead'||!Number.isSafeInteger(q.offset)||q.offset<0||j.reading)throw Error(termDenied)
 j.reading=true
 try{
  const result=await invoke('pty_read',{...ref,offset:q.offset})
  if(!valid()||phonePtys.get(j.id)!==j||!terminalCurrent(j))throw Error(termDenied)
  j.at=linkNow()
  return result
 }finally{j.reading=false}
}
