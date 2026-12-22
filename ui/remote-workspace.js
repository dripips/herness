// Files are opened only by an explicit, paired device request. The caller
// never supplies a native command, a server profile, a root or a user.
const phoneDesks=new WeakMap()
// Existing grants never implicitly include a privileged login.
const phoneProfile=s=>validProfile(s)&&(s.phone===true||(!rootProfile(s)&&s.phone!==false))
function phoneServerProfile({host,port,user,name,dir,protocol}){
 return {host,port,user,name,dir,protocol,agents:false}
}
// Access applies to every component. Neither ".env" nor a plain file below a
// hidden folder may be opened by typing its path on a phone without the grant.
const phoneHidden=name=>name.startsWith('.')||/\.env(?:[.-]|$)/i.test(name)
function phoneEntry(name,fullFiles){
 if(typeof name!=='string'||!name.length||name.length>255||name!==name.trim()||name.endsWith('.')||
    /[\\/:\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)||(!fullFiles&&phoneHidden(name)))return false
 if(/^(?:\.git|\.hg|\.svn|\.ssh|\.gnupg|\.aws|\.kube|\.azure|\.docker|\.keychains?|\.trash|\.DS_Store|\$Recycle\.Bin|System Volume Information|node_modules)$/i.test(name))return false
 if(/^\.?(?:vault|secrets?|credentials?|private|keychains?|keystores?|id_(?:rsa|ed25519|ecdsa|dsa)|auth\.json|netrc)(?:[._-]|$)/i.test(name))return false
 return !/\.(?:pem|key|ppk|p12|pfx|jks|keystore|keychain(?:-db)?|kdbx|mobileprovision|sqlite\d?|db|bak)$/i.test(name)
}
const phoneFileSize=text=>typeof text==='string'&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)&&
 new TextEncoder().encode(text).length<=49152&&mobileGitBytes(text)<=70000
function phonePlainText(text,sensitive){
 if(!phoneFileSize(text))throw Error('Для телефона доступны текстовые файлы до 48 КБ.')
 // A trusted owner may edit values in a protected config. Private-key
 // material stays off this file channel, regardless of the file extension.
 if(/-----BEGIN [\w -]*PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-|AGE-SECRET-KEY-/i.test(text)||
    !sensitive&&/\b(?:sk-|glpat-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[\w-]{10,}/.test(text))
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
 const fullFiles=linkFullFiles(g)&&(!remote||['ssh','sftp'].includes(profile?.protocol))
 const check=()=>{
  if(!valid()||!g.companion||!linkAccess(g.access)||g[remote?'servers':'workspace']!==true||
    fullFiles&&!linkFullFiles(g)||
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
 const path=q.path,parts=typeof path==='string'&&path?path.split('/'):[]
 // A Flutter project can have a normal "windows" source folder. Restrict
 // OS directories only at the root of the corresponding filesystem.
 const diskRoot=/^(?:[a-z]:)?[\\/]+$/i.test(remote?profile.dir:cwd)
 const permitted=(name,depth)=>phoneEntry(name,fullFiles)&&
  !(diskRoot&&depth===0&&/^(?:Windows|System32|System|proc|dev|sys)$/i.test(name))
 if(typeof path!=='string'||path.length>2048||(!listing&&!path)||parts.length>64||
    !parts.every(permitted))
  throw Error('Открой обычный файл в разрешённой папке.')
 const sensitive=parts.some(phoneHidden)
 const key=JSON.stringify([q.server??null,path])
 // Always bind a write to a file previously read through this grant. The
 // native backend checks the exact on-disk version again before replacing.
 let op={op:listing?'list':'read',path:remote?(path?deskJoin(profile.dir,path):profile.dir):path}
 if(remote&&!listing)op.root=false
 if(save){
  const previous=desk.reads.get(key)
  if(!previous||!previous.writable||q.version!==previous.version||!linkFresh(previous.at,3600000))throw Error('Прочитай актуальную версию файла перед сохранением.')
  if(remote&&q.confirmed!==true)throw Error('Подтверди сохранение на сервере.')
  phonePlainText(q.text,sensitive)
  if(q.text.includes('\r'))throw Error('Проверь переводы строк.')
  op={op:'save',path:op.path,version:previous.version,text:remote&&previous.eol==='CRLF'?q.text.replaceAll('\n','\r\n'):q.text}
 }
 let data
 try{
  data=remote?await invoke('server_io',{cwd,profile:phoneServerProfile(profile),phone:true,action:op}):await deskFileAction(cwd,op,check)
 }catch(e){
  if(/изменился|изменил(ся|ась)/i.test(String(e)))throw Error('Файл изменился. Сохрани свою правку отдельно и перечитай файл.')
  throw Error(save?'Не удалось подтвердить запись. Проверь файл на компьютере.':'Не удалось открыть. Проверь права, тип файла и подключение на компьютере.')
 }
 check()
 if(listing){
  const entries=(remote?data.names.map(name=>({name,dir:Array.isArray(data.dirs)?data.dirs.includes(name):null})):data.files)
   .filter(row=>permitted(row.name,parts.length)).map(({name,dir})=>({name,dir}))
   .sort((a,b)=>Number(b.dir)-Number(a.dir)||a.name.localeCompare(b.name,'ru',{numeric:true}))
  const offset=Number.isSafeInteger(q.offset)&&q.offset>=0?q.offset:0
  return {entries:entries.slice(offset,offset+48),total:entries.length,truncated:!!data.truncated}
 }
 if(!linkId(data.version))throw Error('Не удалось проверить версию файла.')
 if(save){
  desk.reads.set(key,{...desk.reads.get(key),version:data.version,at:linkNow()})
  return {version:data.version}
 }
 phonePlainText(data.text,sensitive)
 const text=data.text.replace(/\r\n/g,'\n')
 const eol=remote?(text.includes('\r')||(/\r\n/.test(data.text)&&/(^|[^\r])\n/.test(data.text))?'mixed':data.text.includes('\r\n')?'CRLF':'LF'):data.eol
 const writable=g.access==='project'&&(remote?profile.protocol!=='ftp'&&eol!=='mixed':data.writable===true)
 const result={version:data.version,writable,eol}
 if(desk.reads.size>=80)desk.reads.delete(desk.reads.keys().next().value)
 desk.reads.set(key,{...result,at:linkNow()})
 return {...result,text,...(sensitive?{sensitive:true}:{})}
}
