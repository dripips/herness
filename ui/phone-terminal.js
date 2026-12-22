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
 for(const j of phoneCommands.values())if(j.peer===peer&&(!key||j.g.key===key))closePhoneTerminal(j)
}
function trimPhoneTerminals(){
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
