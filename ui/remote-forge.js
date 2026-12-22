// A phone never supplies a local directory, command, URL or unbounded file
// read. Merge approvals live only in this process and are consumed on use.
const mobileApprovals=new WeakMap(),mobileMerging=new WeakSet()
const mobileGitBytes=value=>new TextEncoder().encode(JSON.stringify(value)).length
function mobileGitPage(payload,key){
 const source=payload[key]
 const rows=[]
 let bytes=mobileGitBytes({...payload,[key]:[],truncated:false})
 for(const row of source){
  bytes+=mobileGitBytes(row)+1
  if(bytes>41000)break
  rows.push(row)
 }
 return {...payload,[key]:rows,truncated:!!payload.truncated||rows.length<source.length}
}
function mobileGitPath(path){
 return progressPath(path)&&!/(?:^|\/)(?:private|vault|certs?|keystore|secrets?|backups?|dumps?)(?:\/|\.|$)|\.(?:kdbx|jks|crt|cer|der|sqlite\d?|db|sql|log|bak|env|ovpn|mobileprovision)$/i.test(path)
}
function mobilePatch(diff,p){
 // Rust has already checked both complete versions of the file. Check the
 // whole patch a second time before any clipping or serialization.
 if(typeof diff!=='string'||!linkTextSafe(diff,p)||
  /\b(?:password|passwd|passphrase|credentials?|secret|authorization|cookie|api[_ -]?key|access[_ -]?key|token|private[_ -]?key|пароль|секрет|токен)\b|\b[\d]{7,12}:[\w-]{30,}|\b[A-Za-z0-9+/_-]{72,}={0,2}/iu.test(diff))
  throw Error('Этот файл нельзя передать на телефон.')
 let end=diff.length
 while(mobileGitBytes(diff.slice(0,end))>40500)end=Math.floor(end*.85)
 return {diff:diff.slice(0,end).replace(/[\uD800-\uDBFF]$/,''),truncated:end<diff.length}
}

async function companionForge(p,g,peer,m,valid){
 const {action,params:q}=m
 const cwd=p.cwd,session=peer.session,merging=action==='merge'
 const stale=()=>{throw Error('Данные изменились. Обнови список на телефоне.')}
 const check=()=>{
  if(!valid()||g.companion!==true||g.forge!==true||!linkAccess(g.access)||p.cwd!==cwd||peer.session!==session||
     (merging&&(g.access!=='project'||remoteBusy(p))))throw Error('Нет доступа или в проекте идёт работа.')
 }
 const call=async(cmd,args={},message='Невозможно прочитать Git. Проверь изменения на компьютере.')=>{
  check()
  let result
  try{result=await invoke(cmd,{cwd,...args})}catch{throw Error(message)}
  check()
  return result
 }
 check()
 if(!q||typeof q!=='object'||Array.isArray(q)||!['repos','files','diff','pulls','merge'].includes(action))stale()
 const {repo}=q
 let pending
 if(merging){
  const ticket=mobileApprovals.get(g)
  pending=ticket?.items.get(q.approval)
  if(!pending||ticket.peer!==peer||ticket.session!==session||ticket.project!==p||ticket.cwd!==cwd||ticket.key!==g.key||
    !linkFresh(ticket.at,180000)||q.confirmed!==true||mobileMerging.has(p))stale()
  mobileApprovals.delete(g)
  if(Object.keys(pending).some(k=>pending[k]!==q[k]))stale()
 }
 const found=await call('change_repos')
 const repos=found.repos.filter(r=>r==='.'||mobileGitPath(r))
 if(action==='repos')return mobileGitPage({repos,truncated:found.truncated},'repos')
 if(!repos.includes(repo))stale()
 const branchMode=action==='files'?q.branchMode===true:action==='diff'&&q.scope==='branch'
 const info=await call('change_list',{repo,branch:branchMode})
 const {branch,commit:sha,base}=info
 const safeRef=ref=>typeof ref==='string'&&ref.length<=512&&linkTextSafe(ref,p)&&!/[\r\n]/.test(ref)
 if(!safeRef(branch)||!safeRef(base)||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})?$/.test(sha))stale()
 if(action==='files'){
  const files=info.files.filter(row=>mobileGitPath(row.path)).map(({scope,path,status})=>({scope,path,status}))
  return mobileGitPage({branch,sha,base,files,hidden:files.length!==info.files.length,truncated:info.truncated},'files')
 }
 if(q.branch!==branch||q.sha!==sha)stale()
 if(action==='diff'){
  const {path,scope}=q
  if(!mobileGitPath(path)||!info.files.some(row=>row.scope===scope&&row.path===path))stale()
  const file=await call('change_file',{repo,path,scope},'Файл изменился или недоступен для передачи.')
  return mobilePatch(file.diff,p)
 }
 if(!branch||!sha)stale()
 const listing=await call('forge',{repo,request:{action:'list',branch,sha}},'Проверь вход в GitLab или GitHub и доступ к репозиторию на компьютере.')
 const {origin,projectId,kind,published}=listing
 if(!safeRef(origin)||!Number.isSafeInteger(projectId)||!['MR','PR'].includes(kind))stale()
 const canMerge=g.access==='project'&&!remoteBusy(p)&&published===sha
 const identity=row=>({repo,branch,sha,origin,projectId,kind,target:row.target,number:row.number})
 if(merging){
  const row=listing.items.find(it=>it.number===pending.number)
  if(!canMerge||mobileMerging.has(p)||!row||row.draft||row.sha!==sha||
    Object.entries(identity(row)).some(([key,value])=>pending[key]!==value))stale()
  mobileMerging.add(p)
  try{
   const request={action:'merge',origin,projectId,branch,sha,target:row.target,number:row.number,confirmed:true}
   const response=await call('forge',{repo,request},'Слияние не подтверждено. Обнови запросы и проверь согласования и тесты.')
   if(response?.merged!==true)stale()
   return {merged:true}
  }finally{mobileMerging.delete(p)}
 }
 const ticket={peer,session,project:p,cwd,key:g.key,at:linkNow(),items:new Map()}
 const items=listing.items.filter(it=>safeRef(it.target)&&Number.isSafeInteger(it.number)&&it.number>0).map(row=>{
  const item={target:row.target,number:row.number,draft:row.draft===true,sha:row.sha,title:progressText(p,row.title,200)||'Заголовок скрыт'}
  if(canMerge&&row.sha===sha&&row.draft===false){
   item.approval=linkNonce()
   ticket.items.set(item.approval,identity(row))
  }
  return item
 })
 mobileApprovals.set(g,ticket)
 return mobileGitPage({origin,projectId,kind,items,truncated:listing.truncated},'items')
}
