// The generated key lives only in this dialog, never in linkView or db.
const relaySetup=(()=>{
 let view,secret=''
 const steps=[
  ['ssh','Подключение по SSH'],['docker','Подготовка Docker'],['build','Сборка Relay на Node.js 24'],
  ['tls','Получение сертификата'],['start','Запуск Relay и nginx'],['verify','Проверка HTTPS и WSS']
 ]
 const connected=()=>network()?.enabled||linkConfig?.configured
 const locked=()=>!!view&&(view.page==='install'||view.busy==='connect'||!!secret&&!view.saved)
 const entry=()=>`<button class="relay-entry" data-do="link-relay-setup">${icon('server',20)}
 <span><strong>Установить свой Relay</strong><small>${connected()?'Текущая сеть и устройства сохранятся':'На чистом сервере по SSH'}</small></span>${icon('chevron-right',17)}</button>`
 const button=(cmd,title,disabled=false,cls='primary')=>`<button class="${cls}" data-relay="${cmd}" ${disabled?'disabled':''}>${title}</button>`
 const actions=(primary,back='Назад')=>`<div class="end">${back?button('back',back,!!view.busy,'plain'):''}${primary}</div>`
 const heading=(title,desc,ico='server')=>`<div class="relay-heading">${icon(ico,22)}<div><h3 tabindex="-1">${esc(title)}</h3><small>${esc(desc)}</small></div></div>`
 const spinner=()=>`<span class="relay-spin">${icon('loader-circle',16)}</span>`
 const ask=(req,onmessage=()=>{})=>{
  const events=new window.__TAURI__.core.Channel()
  events.onmessage=onmessage
  return invoke('relay_setup',{req,events})
 }
 function target(){
  const {host,user,port,advanced,busy}=view
  return heading('Свой Relay','Нужен чистый сервер и доступ к нему по ключу OpenSSH.')+
   `<fieldset ${busy?'disabled':''}>
    <label class="portable-field">Домен или публичный IPv4
     <input id="relay-host" type="text" maxlength="270" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="relay.example.com" value="${esc(host)}">
    </label>
    <details ${advanced?'open':''}><summary>${icon('chevron-right',16)}Параметры SSH<small>${esc(user)} · порт ${esc(port)}</small></summary>
     <div class="relay-fields">
      <label class="portable-field">Пользователь<input id="relay-user" type="text" autocomplete="off" spellcheck="false" maxlength="64" value="${esc(user)}"></label>
      <label class="portable-field">Порт<input id="relay-port" type="text" inputmode="numeric" maxlength="5" autocomplete="off" value="${esc(port)}"></label>
     </div>
    </details>
    <small>Подтверди ключ хоста в OpenSSH. Нужен root или sudo без пароля (sudo -n).</small>
   </fieldset>
   <div class="relay-privacy">${icon('shield-check',18)}<div><b>Сквозное шифрование</b>
    <small>В локальной сети устройства связаны напрямую. Relay дополнительно использует HTTPS и WSS.</small></div>
   </div>`+actions(button('check',busy?spinner()+'Проверяю сервер…':'Проверить сервер',!!busy))
 }
 function review(){
  const {url,user,port}=view
  return heading('Установить Relay?',url,'shield-check')+
   `<ul class="relay-plan">
    <li>${icon('terminal')}<span>SSH · <b>${esc(user)}</b> · порт ${port}</span></li>
    <li>${icon('package')}<span>На чистом сервере Herness установит пакеты и при необходимости Docker. Затем настроит сеть Docker и запустит nginx и Relay на Node.js 24.</span></li>
    <li>${icon('lock')}<span>Для nginx и сертификата Let's Encrypt нужны свободные порты 80 и 443. Домен или IP появится в публичных журналах сертификатов.</span></li>
   </ul>
   ${connected()?'<p class="relay-keep">Текущий Relay и привязки устройств останутся без изменений.</p>':''}
   <label class="check"><input id="relay-agree" type="checkbox">Я принимаю условия Let's Encrypt</label>
   ${button('terms','letsencrypt.org/repository/ '+icon('external-link',13),false,'relay-terms')}`+
   actions(button('install','Установить Relay',true))
 }
 function progress(){
  return heading('Устанавливаю Relay',view.url)+
   `<ol class="relay-progress" aria-live="polite">${steps.map(([,text],i)=>`<li ${i===view.step?'aria-current="step"':''} class="${i>view.step?'pending':''}">
    ${i===view.step?spinner():icon(i<view.step?'circle-check':'circle',16)}${text}</li>`).join('')}</ol>
   <small>Оставь приложение открытым. Установка может занять несколько минут.</small>`
 }
 function result(){
  const {page,url,warning,busy,saved}=view
  if(page==='existing')return heading('На сервере уже есть Relay',url,'cloud-check')+
   `<p>Herness оставил установку без изменений. ${connected()?'Твой компьютер остаётся в текущей сети.':'Используй логин и пароль или ключ этого Relay.'}</p>`+
   actions(button(connected()?'done':'login',connected()?'К устройствам':'Перейти ко входу'))
  const check=page==='unverified'
  const next=check?button('verify',busy?spinner()+'Проверяю…':'Проверить подключение',!!busy):
   connected()?button('done','К устройствам',!saved):button('connect',busy?spinner()+'Подключаю…':'Подключиться',!saved||!!busy)
  return heading(check?'Проверь подключение к Relay':'Relay готов',url,check?'shield-alert':'circle-check')+
   `${check?`<div class="link-caution">${esc(warning||'Сервер установлен. Пока не удалось подтвердить подключение.')}</div>`:''}
   <label for="relay-key"><b>Ключ сервера</b></label>
   <div class="relay-key">
    <input id="relay-key" readonly type="password" autocomplete="off" spellcheck="false">
    <button class="ib" data-relay="reveal" aria-label="Показать ключ" title="Показать ключ">${icon('eye',17)}</button>
    ${button('copy',icon('copy',16)+'Копировать',false,'plain')}
   </div>
   <small>Сохрани ключ в менеджере паролей. Он понадобится для других устройств. На сервере он доступен в <code>/etc/herness-relay/token</code>.</small>
   <label class="check"><input type="checkbox" id="relay-saved" ${saved?'checked':''} ${busy?'disabled':''}>Я сохранил ключ</label>
   ${connected()?'<p class="relay-keep">Текущий Relay и привязки устройств сохранены.</p>':''}
   <div class="end">${check||!connected()?button('done','Готово',!saved||!!busy,'plain'):''}${next}</div>`
 }
 function draw(){
  if(!view||!linkScreen()||linkView.screen!=='relay-setup')return
  const body=({target,review,install:progress})[view.page]||result
  $('#link-panel').innerHTML=`<div id="relay-setup"><div role="alert" id="link-error" hidden></div>${body()}</div>`
  if($('#relay-key'))$('#relay-key').value=secret
  modal.scrollTop=0
  ;($('#relay-host:enabled')||$('#relay-setup h3')).focus({preventScroll:true})
 }
 function start(){
  if(!locked()){clear();view={page:'target',host:'',user:'root',port:22}}
  linkGo('relay-setup')
 }
 function clear(){
  if($('#relay-key'))$('#relay-key').value=''
  secret=''
  view=null
 }
 function address(){
  const host=$('#relay-host').value.trim().toLowerCase().replace(/^https:\/\//,'').replace(/\/$/,'')
  const labels=host.split('.')
  const valid=/^[0-9.]+$/.test(host)
   ? labels.length===4&&labels.every(x=>/^(0|[1-9]\d{0,2})$/.test(x)&&Number(x)<=255)
   : labels.length>1&&/[a-z]/.test(labels.at(-1))&&labels.every(x=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x))
  if(!valid||host.length>253)throw Error('Укажи домен или публичный IPv4 без порта и пути.')
  const user=$('#relay-user').value.trim(),port=$('#relay-port').value
  if(!/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(user)||!/^[0-9]{1,5}$/.test(port)||+port<1||+port>65535)
   throw Error('Проверь имя пользователя SSH и порт от 1 до 65535.')
  return {host,user,port:+port}
 }
 async function action(cmd,btn){
  const v=view
  if(!v||v.busy||!$('#relay-setup'))return
  $('#link-error').hidden=true
  try{
   if(cmd==='back'&&['review','existing'].includes(v.page)){
    v.page='target';return draw()
   }
   if(cmd==='back'||cmd==='login'||cmd==='done'){
    if(locked())return
    clear()
    linkGo(network()?.enabled?'home':'setup')
    if(cmd==='login'&&!connected()){$('#link-url').value=v.url;$('#link-login').focus()}
    return
   }
   if(cmd==='check'&&v.page==='target'){
    const params=address()
    Object.assign(v,params,{busy:cmd,advanced:$('#relay-setup details').open})
    draw()
    const reply=await ask({op:'check',...params})
    if(v!==view)return
    if(!['ready','existing'].includes(reply.status)||reply.url!=='https://'+v.host||reply.status==='ready'&&!/^[0-9a-f]{32}$/.test(reply.plan))
     throw Error('Адрес или план установки изменился. Проверь сервер ещё раз.')
    Object.assign(v,{page:reply.status==='existing'?'existing':'review',url:reply.url,plan:reply.plan})
   }else if(cmd==='terms')return await ask({op:'terms'})
   else if(cmd==='install'&&v.page==='review'&&$('#relay-agree').checked){
    Object.assign(v,{page:'install',busy:cmd,step:0})
    draw()
    const reply=await ask({op:'install',plan:v.plan,accepted:true},step=>{
     if(v!==view||v.page!=='install'||!$('#relay-setup'))return
     const index=steps.findIndex(([id])=>id===step)
     if(index<=v.step)return
     v.step=index;draw()
    })
    if(v!==view)return
    if(!reply.token||reply.url!==v.url||!['installed','unverified'].includes(reply.status))
     throw Error('Не удалось получить ключ. Проверь файл /etc/herness-relay/token на сервере.')
    secret=reply.token
    v.page=reply.status;v.warning=reply.warning
   }else if(cmd==='verify'&&v.page==='unverified'){
    v.busy=cmd;draw()
    const reply=await ask({op:'verify',plan:v.plan})
    if(v!==view)return
    if(reply.status==='installed')v.page='installed'
    else v.warning=reply.warning
   }else if(cmd==='connect'&&v.page==='installed'&&v.saved&&!connected()){
    v.busy=cmd;draw()
    linkConfig=await linkIPC('info')
    if(connected())throw Error('На компьютере уже настроен Relay. Текущее подключение сохранено.')
    await linkConnect(v.url,{token:secret})
    clear();return
   }else if(cmd==='copy'&&secret){
    try{
     await navigator.clipboard.writeText(secret)
     btn.innerHTML=icon('check',16)+'Скопировано'
    }catch{
     $('#relay-key')?.select()
     throw Error('Скопируй выделенный ключ сочетанием клавиш.')
    }
    return
   }else if(cmd==='reveal'&&secret){
    const field=$('#relay-key'),show=field.type==='password'
    field.type=show?'text':'password'
    btn.title=show?'Скрыть ключ':'Показать ключ'
    btn.setAttribute('aria-label',btn.title)
    btn.setAttribute('aria-pressed',String(show))
    return
   }else return
   v.busy='';draw()
  }catch(error){
   if(v!==view||!$('#relay-setup'))return
   if(v.page==='install')v.page='target'
   if(v.busy){v.busy='';draw()}
   const message=String(error?.message||error)
   linkWarning(secret&&message.includes(secret)?'Не удалось выполнить действие. Проверь соединение.':message)
  }
 }
 modal.addEventListener('change',e=>{
  if(['relay-user','relay-port'].includes(e.target.id)){
   $('#relay-setup summary small').textContent=$('#relay-user').value+' · порт '+$('#relay-port').value
  }
  if(e.target.id==='relay-agree')$('[data-relay=install]').disabled=!e.target.checked
  if(e.target.id==='relay-saved'){
   view.saved=e.target.checked
   for(const b of modal.querySelectorAll('[data-relay=done],[data-relay=connect]'))b.disabled=!view.saved
  }
 })
 modal.addEventListener('keydown',e=>{
  if(e.key==='Enter'&&!e.isComposing&&e.target.matches('#relay-setup fieldset input')){
   e.preventDefault();action('check')
  }
 })
 function guard(e){
  if(locked()&&$('#relay-setup')){
   e.preventDefault();e.stopImmediatePropagation()
   linkWarning(secret?'Сначала сохрани ключ и отметь это внизу.':'Дождись завершения установки.')
  }
 }
 modal.addEventListener('click',e=>{
  if(e.target.closest('[data-do="close"]'))return guard(e)
  const btn=e.target.closest('#relay-setup button[data-relay]')
  if(btn&&e.isTrusted)action(btn.dataset.relay,btn)
 },true)
 modal.addEventListener('cancel',guard)
 modal.addEventListener('close',()=>{
  if(modal.open||!view)return
  if(!locked())return clear()
  popup('Компьютеры','<div id="link-panel"></div>',true)
  modal.classList.add('link-modal')
  linkGo('relay-setup')
 })
 return {entry,start,draw,locked}
})()
