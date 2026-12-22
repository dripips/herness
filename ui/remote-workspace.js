// Files are opened only by an explicit, paired device request. The caller
// never supplies a native command, a server profile, a root or a user.
const phoneDesks=new WeakMap()
// Existing grants never implicitly include a privileged login.
const phoneProfile=s=>validProfile(s)&&(s.phone===true||(!rootProfile(s)&&s.phone!==false))
function phoneServerProfile({host,port,user,name,dir,protocol}){
 return {host,port,user,name,dir,protocol,agents:false}
}
function phoneEntry(name){
 return typeof name==='string'&&name.length>0&&name.length<=255&&name===name.trim()&&
  !/[\\/\x00-\x1f:\u202a-\u202e\u2066-\u2069]/.test(name)&&!name.startsWith('.')&&
  !/^(?:vault|secrets?|credentials?|private|node_modules|keychain|keystore|id_(rsa|ed25519|ecdsa|dsa)|auth\.json|netrc)(?:[.-]|$)|\.(?:pem|key|p12|pfx|jks|kdbx|env|mobileprovision|sqlite\d?|db|bak)$/i.test(name)
}
const phoneFileSize=text=>typeof text==='string'&&!text.includes('\0')&&
 new TextEncoder().encode(text).length<=49152&&mobileGitBytes(text)<=70000
function phonePlainText(text){
 if(!phoneFileSize(text))throw Error('Для телефона доступны текстовые файлы до 48 КБ.')
 if(/-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-|glpat-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[\w-]{10,}/.test(text))
  throw Error('Файл содержит закрытые данные и доступен только на компьютере.')
}
async function companionWorkspace(p,g,peer,m,valid){
 const {action,params:q}=m,cwd=p.cwd,session=peer.session
 const listing=action==='wsList',profiles=action==='wsServers',save=action==='wsSave'
 if(!q||typeof q!=='object'||Array.isArray(q))throw Error('Проверь параметры запроса.')
 const remote=profiles||q.server!=null
 let desk=phoneDesks.get(g)
 if(!desk){desk={profiles:new Map(),reads:new Map()};phoneDesks.set(g,desk)}
 const profile=remote&&!profiles?desk.profiles.get(q.server):null
 const check=()=>{
  if(!valid()||!g.companion||!linkAccess(g.access)||g[remote?'servers':'workspace']!==true||
    p.cwd!==cwd||peer.session!==session||computerRun()||
    (save&&(g.access!=='project'||remoteBusy(p))))throw Error('Доступ закрыт или проект занят. Обнови проект.')
  if(remote&&!profiles&&(!linkKey(q.server)||!profile||!p.servers?.includes(profile)||!phoneProfile(profile)))
   throw Error('Подключение изменилось. Обнови список серверов.')
 }
 check()
 if(profiles){
  const items=(p.servers||[]).filter(phoneProfile).slice(0,32)
  for(const [id,item] of desk.profiles)if(!items.includes(item))desk.profiles.delete(id)
  return {servers:items.map(item=>{
   let id=[...desk.profiles].find(([,v])=>v===item)?.[0]
   if(!id){id=linkNonce();desk.profiles.set(id,item)}
   const {name,protocol,host,port,dir}=item
   return {id,name,protocol,host,port,dir,...(phoneShellAllowed(g,item)?{terminal:true}:{}),...(rootProfile(item)?{root:true}:{})}
  })}
 }
 const path=q.path
 if(typeof path!=='string'||path.length>2048||(!listing&&!path)||
   (path&&(!path.split('/').every(phoneEntry)||path.split('/').length>64)))
  throw Error('Открой обычный файл в разрешённой папке.')
 const key=JSON.stringify([q.server??null,path])
 // Always bind a write to a file previously read through this grant. The
 // native backend checks the exact on-disk version again before replacing.
 let op={op:listing?'list':'read',path:remote?(path?deskJoin(profile.dir,path):profile.dir):path}
 if(remote&&!listing)op.root=false
 if(save){
  const previous=desk.reads.get(key)
  if(!previous||!previous.writable||q.version!==previous.version||!linkFresh(previous.at,3600000))throw Error('Прочитай актуальную версию файла перед сохранением.')
  if(remote&&q.confirmed!==true)throw Error('Подтверди сохранение на сервере.')
  phonePlainText(q.text)
  if(q.text.includes('\r'))throw Error('Проверь переводы строк.')
  op={op:'save',path:op.path,version:previous.version,text:remote&&previous.eol==='CRLF'?q.text.replaceAll('\n','\r\n'):q.text}
 }
 let data
 try{
  data=remote?await invoke('server_io',{cwd,profile:phoneServerProfile(profile),action:op}):await deskFileAction(cwd,op)
 }catch(e){
  if(/изменился|изменил(ся|ась)/i.test(String(e)))throw Error('Файл изменился. Сохрани свою правку отдельно и перечитай файл.')
  throw Error(save?'Не удалось подтвердить запись. Проверь файл на компьютере.':'Не удалось открыть. Проверь права, тип файла и подключение на компьютере.')
 }
 check()
 if(listing){
  const entries=(remote?data.names.map(name=>({name,dir:Array.isArray(data.dirs)?data.dirs.includes(name):null})):data.files)
   .filter(row=>phoneEntry(row.name)).map(({name,dir})=>({name,dir}))
   .sort((a,b)=>Number(b.dir)-Number(a.dir)||a.name.localeCompare(b.name,'ru',{numeric:true}))
  const offset=Number.isSafeInteger(q.offset)&&q.offset>=0?q.offset:0
  return {entries:entries.slice(offset,offset+48),total:entries.length,truncated:!!data.truncated}
 }
 if(!linkId(data.version))throw Error('Не удалось проверить версию файла.')
 if(save){
  desk.reads.set(key,{...desk.reads.get(key),version:data.version,at:linkNow()})
  return {version:data.version}
 }
 phonePlainText(data.text)
 const text=data.text.replace(/\r\n/g,'\n')
 const eol=remote?(text.includes('\r')||(/\r\n/.test(data.text)&&/(^|[^\r])\n/.test(data.text))?'mixed':data.text.includes('\r\n')?'CRLF':'LF'):data.eol
 const writable=g.access==='project'&&(remote?profile.protocol!=='ftp'&&eol!=='mixed':data.writable===true)
 const result={version:data.version,writable,eol}
 if(desk.reads.size>=80)desk.reads.delete(desk.reads.keys().next().value)
 desk.reads.set(key,{...result,at:linkNow()})
 return {...result,text}
}
