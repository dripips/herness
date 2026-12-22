// The local changes view never contacts the host until the user asks.
function forgePanel(cwd,repo,{branch,commit,base}){
 if(!branch||!commit)return '<div class="forge">Для MR или PR выбери ветку с коммитами.</div>'
 const context=esc(JSON.stringify({cwd,repo,branch,sha:commit,base}))
 return `<section class="forge" data-forge-context="${context}" aria-label="Запросы на слияние"></section>`
}

function forgeMounted(){
 const el=modal.querySelector('[data-forge-context]')
 if(!el||el.dataset.ready)return
 el.dataset.ready='true'
 const {cwd,repo,branch,sha,base}=JSON.parse(el.dataset.forgeContext)
 let data,editor='',selected,busy='',error='',result='',title='',stale=false,preview='',complete=false
 const button=(action,text,symbol,options='')=>`<button type="button" class="${['create','merge','publish'].includes(action)?'primary':'plain'}" data-forge="${action}" ${options}>${symbol?icon(symbol,15):''}${esc(text)}</button>`
 const source=target=>`<span class="forge-route"><bdi>${esc(branch)}</bdi> ${icon('arrow-right',14)} <bdi>${esc(target)}</bdi></span>`
 const tag=item=>`${data.kind} ${data.kind==='MR'?'!':'#'}${item.number}`
 const canCreate=()=>!!title.trim()&&!!preview&&!stale&&data.published===sha
 const canPublish=()=>!stale&&branch!==data.target&&data.published!==sha
 async function previewBranch(){
  const box=el.querySelector('.forge-preview')
  const expected='origin/'+data.target
  let info
  // Compare committed files only. A local branch named "main" is not a
  // substitute for the remote-tracking ref for the server's target.
  if(base===expected)info=await invoke('change_list',{cwd,repo,branch:true}).catch(()=>null)
  if(!box.isConnected)return
  if(info&&(info.branch!==branch||info.commit!==sha)){
   stale=true
   preview='<div class="forge-alert">Ветка или коммит изменились. Обнови список изменений.</div>'
  }else if(!info||info.base!==expected){
   preview=`<div class="forge-alert">Не удалось сравнить с <bdi>${esc(expected)}</bdi>. ${editor==='push'?'Для публикации нужна локальная копия целевой ветки.':'Перед созданием проверь изменения в браузере.'}</div>`
  }else{
   const files=info.files.filter(row=>row.scope==='branch')
   complete=!info.truncated&&files.length===info.files.length
   const labels={A:'Добавлен',M:'Изменён',D:'Удалён',T:'Изменён тип'}
   const rows=files.map(({status,path})=>`<li><span class="change-letter" data-kind="${esc(status)}" aria-label="${esc(labels[status]||status)}">${esc(status)}</span><bdi>${esc(path)}</bdi></li>`).join('')
   preview=`<strong>Файлы в коммитах · ${files.length}</strong>
    <div class="forge-caption">Сравнение с локальной копией <bdi>${esc(expected)}</bdi>. Она могла устареть.</div>
    ${rows?`<ul tabindex="0" aria-label="Файлы запроса">${rows}</ul>`:'<div class="forge-caption">В локальной истории отличий нет.</div>'}
    ${info.truncated?`<div class="forge-alert">Список неполный. ${editor==='push'?'Публикация недоступна.':'Проверь все изменения в браузере.'}</div>`:''}`
  }
  box.innerHTML=preview
  if(editor==='push')el.querySelector('[data-forge-publish-confirm]').disabled=!complete
  else el.querySelector('[data-forge=create]').disabled=!canCreate()
  el.querySelector('.forge-editor').scrollIntoView({block:'nearest'})
 }
 const previewBox=()=>`<div class="forge-preview">${preview||'<span role="status">Сравниваю коммиты ветки…</span>'}</div>`
 function entry(item,i){
  const valid=!item.draft&&!stale&&item.sha===sha&&data.published===sha
  const reason=item.draft?'Черновик':item.sha!==sha?'Другая ревизия':''
  return `<div class="forge-entry"><div><strong>${tag(item)}</strong> <bdi>${esc(item.title)}</bdi>
   <div class="forge-caption">${source(item.target)} · ${esc(item.sha.slice(0,10))}${reason?' · '+reason:''}</div></div>
   <div class="forge-actions">${button('open','Открыть','external-link',`data-index="${i}"`)}
   ${valid?button('review','Слить…','git-merge',`data-index="${i}"`):''}</div></div>`
 }
 function body(){
  if(!data)return ''
  if(editor==='push')return `<div class="forge-editor">
   <div><strong>Публикация ветки</strong> · ${source('origin/'+branch)}</div>
   <div>Локальный коммит <code>${esc(sha)}</code></div>
   <div class="forge-caption">${data.published?'Сейчас в origin <code>'+esc(data.published)+'</code>':'Ветка в origin пока не подтверждена.'}</div>
   <div>В origin уйдёт вся история ветки до выбранного коммита, включая промежуточные изменения. В списке итоговая разница с локальной копией целевой ветки. Правки вне коммитов останутся на компьютере.</div>
   ${previewBox()}
   <label><input type="checkbox" data-forge-publish-confirm disabled> Подтверждаю отправку истории ветки <bdi>${esc(branch)}</bdi> в <bdi>${esc(data.origin)}</bdi></label>
   <div class="forge-actions">${button('cancel','Отмена')}${button('publish','Опубликовать ветку','arrow-up','disabled')}</div></div>`
  if(editor){
   const creating=editor==='new',target=creating?data.target:selected.target
   return `<div class="forge-editor"><div><strong>${creating?'Новый '+data.kind:tag(selected)}</strong> · ${source(target)}</div>
    ${creating?`<label>Заголовок <input data-forge-title maxlength="180" autocomplete="off" value="${esc(title)}" placeholder="Что изменилось в ветке"></label>`:`<bdi>${esc(selected.title)}</bdi>`}
    <div class="forge-caption">Опубликованный коммит <code>${esc(sha)}</code>. Локальные правки не попадут в запрос.</div>
    ${creating?previewBox():`<label><input type="checkbox" data-forge-confirm> Подтверждаю слияние ${tag(selected)} в <bdi>${esc(target)}</bdi> на сервере</label>`}
    <div class="forge-actions">${button('cancel','Отмена')}${creating?button('create','Создать '+data.kind,'git-pull-request',canCreate()?'':'disabled'):button('merge','Подтвердить слияние','git-merge','disabled')}</div></div>`
  }
  const warning=!data.published?'Не удалось подтвердить публикацию ветки.':
   data.published!==sha?`В origin и локально разные коммиты. В origin — ${data.published.slice(0,10)}, локально — ${sha.slice(0,10)}.`:''
  const create=!stale&&!warning&&branch!==data.target&&!data.items.some(it=>it.target===data.target)
  return `${data.items.map(entry).join('')}
   ${data.truncated?'<div class="forge-caption">Показаны запросы из первых 100 результатов.</div>':''}
   ${warning?`<div class="forge-alert">${esc(warning)}</div>`:''}
   ${!data.items.length||create||canPublish()?`<div class="forge-entry"><div class="forge-caption">${data.items.length?'':`Открытых ${data.kind} нет. `}${branch===data.target?'Это основная ветка.':source(canPublish()?'origin/'+branch:data.target)}</div>
   ${create?button('new','Создать '+data.kind+'…','plus'):canPublish()?button('push','Опубликовать ветку…','arrow-up'):''}</div>`:''}`
 }
 function draw(){
  if(!el.isConnected)return
  el.innerHTML=`<div class="forge-top">${icon('git-pull-request',16)}<strong>${data?esc(data.origin):'GitLab и GitHub'}</strong>
   ${editor?'':button('list',data?'Обновить':'Проверить MR / PR','refresh-cw')}</div>
   ${busy?`<div role="status" class="forge-caption">${busy}</div>`:''}
   ${error?`<div role="alert" class="forge-alert">${esc(error)}</div>`:''}
   ${result?`<div role="status" class="forge-success">${esc(result)}</div>`:''}
   ${body()}`
  if(busy)el.querySelectorAll('button,input').forEach(node=>node.disabled=true)
 }
 el.addEventListener('input',e=>{
  if(e.target.matches('[data-forge-title]')){
   title=e.target.value
   el.querySelector('[data-forge=create]').disabled=!canCreate()
  }
  if(e.target.matches('[data-forge-confirm]'))el.querySelector('[data-forge=merge]').disabled=!e.target.checked
  if(e.target.matches('[data-forge-publish-confirm]'))el.querySelector('[data-forge=publish]').disabled=!complete||!e.target.checked
 })
 el.addEventListener('click',async e=>{
  const btn=e.target.closest('button[data-forge]')
  if(!btn||busy||btn.disabled)return
  const action=btn.dataset.forge,item=data?.items[btn.dataset.index]
  error=result=''
  if(['new','review','push','cancel'].includes(action)){
   editor=action==='cancel'?'':action
   selected=item
   preview=''
   complete=false
   draw()
   el.querySelector('input')?.focus()
   if(editor==='new'||editor==='push')await previewBranch()
   return
  }
  const request={action,branch,sha,origin:data?.origin,projectId:data?.projectId}
  if(action==='merge'){
   if(!selected||!el.querySelector('[data-forge-confirm]')?.checked)return
   Object.assign(request,{number:selected.number,target:selected.target,confirmed:true})
  }else if(action==='publish'){
   if(editor!=='push'||!complete||!canPublish()||!el.querySelector('[data-forge-publish-confirm]')?.checked)return
   Object.assign(request,{target:data.target,expected:data.published||null,confirmed:true})
  }else if(action==='create'){
   if(!canCreate())return
   Object.assign(request,{title:title.trim(),target:data.target})
  }else if(action==='open')request.number=item.number
  busy={list:'Проверяю ветку и открытые запросы…',publish:'Проверяю и публикую ветку…',create:'Создаю запрос…',merge:'Проверяю и отправляю на слияние…',open:'Открываю…'}[action]
  draw()
  try{
   const response=await invoke('forge',{cwd,repo,request})
   if(action==='list'){data=response;stale=false}
   if(action==='publish'){
    if(response?.published!==sha)throw Error('Публикация не подтверждена. Обнови список.')
    data.published=sha
    result='Ветка опубликована. Обнови список запросов.'
   }
   if(action==='create'){
    data.items.unshift(response)
    result=`${tag(response)} создан`
    title=''
   }
   if(action==='merge'){
    if(response?.merged!==true)throw Error('Слияние не подтверждено. Обнови список.')
    result=`${tag(selected)} слит в ${selected.target}. Локальная ветка не менялась.`
    data.items=data.items.filter(row=>row!==selected)
    stale=true
   }
  }catch(e){
   error=String(e)
   if(action!=='open')stale=true
  }finally{
   busy=editor=''
   selected=null
   draw()
  }
 })
 draw()
}
