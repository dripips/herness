// Transfers are documents. Opening one never resumes a session or runs a command.
const portableAction = (() => {
  const format = 'herness/1';
  const labels = {task:'Передача задачи', check:'Запрос проверки', report:'Отчёт о проверке'};
  const states = {active:'В работе', done:'Готово', paused:'На паузе', error:'Ошибка'};
  const maxBytes = 128 * 1024;
  const bytes = text => new TextEncoder().encode(text).length;
  const current = () => document.querySelector('dialog[open] #portable-body');
  const menu = (title, body) => popup(title, '<section id="portable-body">'+body+'</section>', true);
  let pending;

  function requireValid(condition, message='Неверный формат файла Herness. Выбери JSON, сохранённый через раздел «Передача».'){
    if(!condition) throw new Error(message);
  }
  function fields(value, names){
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k));
  }
  function text(value, length){
    return typeof value === 'string' && value.trim().length && value.length <= length
      && !/[\x00-\x08\x0B\x0C\x0E-\x1F\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]/u.test(value);
  }
  function validGit(git){
    return git === null || (fields(git,['branch','commit','dirty'])
      && text(git.branch, 256) && typeof git.commit==='string' && /^[a-f0-9]{7,64}$/i.test(git.commit)
      && typeof git.dirty==='boolean');
  }
  function parse(raw){
    requireValid(typeof raw === 'string');
    requireValid(bytes(raw)<=maxBytes,'Этот файл больше 128 КБ. Уменьши число сообщений или заметок при экспорте.');
    let data;
    try{data=JSON.parse(raw.replace(/^\uFEFF/,''))}catch{throw new Error('Не удалось прочитать JSON. Проверь файл и повтори импорт.')}
    requireValid(fields(data,['format','kind','project','createdAt','git','title','state','summary','messages','notes'])
      && data.format === format && typeof data.kind==='string' && Object.hasOwn(labels,data.kind)
      && text(data.project,128) && !/[\\/\r\n]/.test(data.project)
      && text(data.createdAt,32) && Number.isFinite(Date.parse(data.createdAt))
      && validGit(data.git) && text(data.title,160)
      && typeof data.state==='string' && Object.hasOwn(states,data.state) && text(data.summary,4000)
      && Array.isArray(data.messages) && data.messages.length<=12
      && data.messages.every(m=>fields(m,['role','text'])&&['assistant','user'].includes(m.role)&&text(m.text,4000))
      && Array.isArray(data.notes) && data.notes.length<=24
      && data.notes.every(n=>fields(n,['title','text'])&&text(n.title,160)&&text(n.text,1500)));
    return data;
  }

  // Best effort only. Text is shown to the sender before saving, extra context is opt-in.
  function scrub(value, cwd, limit){
    const cleaned=String(value||'').slice(0,limit*4).replaceAll(cwd || '\x00','[проект]')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\u202A-\u202E\u2066-\u2069]/gu,'')
      .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gi,'[ключ скрыт]')
      .replace(/\b(?:sk-[\w-]{12,}|gh[porsu]_[\w]{12,}|github_pat_[\w]+|xox[baprs]-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,'[скрыто]')
      .replace(/(?:authorization|cookie|[\w-]{0,40}(?:password|passwd|secret|api[_-]?key|token)|пароль|токен)["']?\s*[:=][^\n]*/gi,'[скрыто]')
      .replace(/\bbearer\s+\S+/gi,'[скрыто]')
      .replace(/\b[a-z][\w+.-]*:\/\/[^\s/@]+@/gi,'[адрес скрыт]@')
      .replace(/(?:\b[A-Za-z]:[\\/]|\\\\|~\/|\/(?:Users|home|private|opt|tmp|var|mnt|Volumes|root)\/)[^\s`"'<>]*/g,'[локальный путь]')
      .trim();
    return cleaned.length>limit?cleaned.slice(0,limit-1).replace(/[\uD800-\uDBFF]$/,'')+'…':cleaned;
  }
  function gitLabel(git){
    return git ? esc(git.branch)+' · '+esc(git.commit.slice(0,10))+(git.dirty?' · есть локальные изменения':'') : 'Версия Git неизвестна';
  }
  async function gitInfo(p){
    const info=await invoke('git_info',{cwd:p.cwd});
    if(!info)return null;
    const git={branch:scrub(info.branch||'HEAD',p.cwd,256),commit:info.commit,dirty:info.dirty};
    return validGit(git)?git:null;
  }

  function home(p,t){
    const ready=t && !t.pending && ['done','error','paused'].includes(t.state);
    const options=[
      option('portable-import','Открыть файл Herness','Продолжить задачу или получить результат','folder-open')
    ];
    if(ready){
      if(t.portable?.kind==='check')options.push(option('portable-report','Вернуть отчёт','Сохранить результат для исходного компьютера','file-text'));
      options.push(option('portable-task','Передать задачу','Перенести состояние и выбранные сообщения','arrow-left-right'));
      options.push(option('portable-check','Запросить проверку','Подготовить задание для другого компьютера','monitor-play'));
    }
    menu('Между компьютерами',
      '<div class="scope">'+icon('monitor-smartphone',22)+'<span><b>'+esc(p.name)+'</b><small>'+esc(t?.title||'Задача не выбрана')+'</small></span></div>'+
      options.join('')+
      (!ready ? paragraph(t?'Дождись завершения текущего запуска перед экспортом.':'Для экспорта выбери задачу в проекте.'):'')+
      '<p class="footnote">Сохрани JSON в общей папке или на флешке. На втором компьютере открой копию проекта и загрузи файл здесь. Синхронизируй код отдельно через Git.</p>');
  }

  function extras(name, heading, entries){
    if(!entries.length)return '';
    return '<details class="portable-list"><summary>'+icon('chevron-down',15)+heading+' · '+entries.length+'</summary>'+
      entries.map((item,i)=>`<label class="portable-item"><input type="checkbox" name="${name}" value="${i}"><span><strong>${esc(item.title||speaker(item.role))}</strong><small>${esc(item.text)}</small></span></label>`).join('')+
      '</details>';
  }
  const speaker=role=>role==='user'?'Пользователь':'Ассистент';
  function compose(kind,p,t,git){
    const clean=(s,n)=>scrub(s,p.cwd,n);
    const messages=t.messages.filter((m,i)=>['user','assistant'].includes(m.role)&&m.text&&!t.outdated?.[(m.review?'review':m.role)+':'+i]).slice(-12)
      .map(m=>({role:m.role,text:clean(m.text,4000)})).filter(m=>m.text);
    const notes=(p.memo||[]).filter(n=>!n.outdated).slice(0,24).map(n=>({title:clean(n.title,160),text:clean(n.text,1500)}))
      .filter(n=>n.title&&n.text);
    const title=clean(kind==='report'?t.portable.title:t.title,160);
    const last=messages.filter(m=>m.role==='assistant').at(-1)?.text;
    const reportPending=kind==='report' && t.messages.length<=t.portable.messages.length+1;
    const summary=kind==='check'||reportPending?'':(last||messages.at(-1)?.text||'');
    const prompt={task:'Что сделано и что осталось',check:'Что проверить на втором компьютере',report:'Результат и замечания'}[kind];
    pending={kind,pid:p.id,tid:t.id,git,messages,notes};
    menu(labels[kind],
      '<div class="scope">'+icon('git-branch',19)+'<span><b>'+esc(p.name)+' · '+states[t.state]+'</b><small>'+gitLabel(git)+'</small></span></div>'+
      `<label class="portable-field">Название<input id="portable-title" maxlength="160" value="${esc(title)}"></label>
       <label class="portable-field">${prompt}<textarea id="portable-summary" rows="5" maxlength="4000" placeholder="Кратко опиши задачу">${esc(summary)}</textarea></label>`+
      extras('messages','Добавить сообщения',messages)+extras('notes','Добавить заметки',notes)+
      paragraph('JSON содержит открытый текст. Проверь выбранные данные и удали секреты. Файлы проекта, локальные настройки и права не переносятся.'+
        (git?.dirty?' Изменения вне коммита останутся на этом компьютере.':''))+
      '<p class="portable-error" role="alert"></p>'+actions('portable-save','Сохранить JSON','portable-open','Назад'));
  }
  function collect(root,p,t){
    const field=(id,limit)=>scrub(root.querySelector('#portable-'+id).value,p.cwd,limit);
    const selected=key=>Array.from(root.querySelectorAll('input[name="'+key+'"]:checked'),box=>pending[key][Number(box.value)]);
    const title=field('title',160), summary=field('summary',4000);
    requireValid(title&&summary,'Заполни название и описание.');
    const data={format,kind:pending.kind,project:scrub(p.name,p.cwd,128),createdAt:new Date().toISOString(),
      git:pending.git,title,state:t.state,summary,messages:selected('messages'),notes:selected('notes')};
    const raw=JSON.stringify(data,null,2);
    parse(raw);
    return raw;
  }

  function preview(p,data,local){
    const comparable=name=>name.normalize('NFC').trim().toLowerCase();
    requireValid(comparable(p.name)===comparable(data.project),
      'Файл относится к проекту «'+data.project+'». Сейчас открыт «'+p.name+'». Выбери нужный проект и повтори импорт.');
    const old=data.git;
    const unsure=!old||!local||old.dirty||local.dirty;
    const changed=old&&local&&old.commit!==local.commit;
    const caution=changed?'Коммиты различаются. Сверь код перед продолжением.':
      unsure?'Есть локальные изменения или нет версии Git. Вручную сверь обе копии проекта.':'';
    const items=[...data.messages.map(m=>[speaker(m.role),m.text]),...data.notes.map(n=>[n.title,n.text])];
    pending={pid:p.id,data,caution};
    menu(labels[data.kind],
      '<div class="scope">'+icon('folder-open',19)+'<span><b>Открыть в '+esc(p.name)+'</b><small>'+esc(p.cwd)+'</small></span></div>'+
      '<div class="portable-meta"><small>В файле</small><span>'+gitLabel(data.git)+'</span><small>Здесь</small><span>'+gitLabel(local)+'</span></div>'+
      (caution?'<div class="warn">'+icon('triangle-alert')+caution+'</div>':'')+
      pair(esc(data.title),'<span class="portable-copy">'+esc(data.summary)+'</span>')+
      (items.length?'<details class="portable-list"><summary>'+icon('chevron-down',15)+'Сообщения и заметки · '+items.length+'</summary>'+
        items.map(([name,body])=>pair(esc(name),'<span class="portable-copy">'+esc(body)+'</span>')).join('')+'</details>':'')+
      paragraph('Проверь содержимое и источник файла. Будет создана отдельная задача в режиме чтения. Заметки останутся внутри задачи. Запуск только после твоего сообщения.')+
      actions('portable-accept','Создать задачу','portable-open','Отмена'));
  }
  function imported(data,caution){
    const {kind,title,summary,notes,git,messages}=data;
    const prefix=kind==='check'?'Проверка · ':kind==='report'?'Отчёт · ':'';
    const context=[
      labels[kind]+' · '+states[data.state]+' · '+new Date(data.createdAt).toLocaleString('ru-RU'),
      git?'Git · '+git.branch+' · '+git.commit:'',caution,summary,
      ...notes.map(n=>'Заметка «'+n.title+'»\n'+n.text),
      kind==='check'?'Запрошена только проверка, без правок. Запусти её отдельным сообщением, затем выбери «Вернуть отчёт».':''
    ].filter(Boolean).join('\n\n');
    return {title:(prefix+title).slice(0,160),messages:[...messages,{role:'assistant',text:context}],portable:data};
  }
  async function dispatch(cmd){
    const p=project(),t=task();
    if(!p){notice('Сначала открой проект');return}
    if(cmd==='portable-open'){pending=undefined;home(p,t);return}
    if(cmd==='portable-save'||cmd==='portable-accept'){
      const root=current();
      if(!root||!pending||pending.pid!==p.id)return home(p,t);
      if(root.ariaBusy==='true')return;
      root.ariaBusy='true';
      try{
        if(cmd==='portable-accept'){
          if(!pending.data)return;
          await importPortable(imported(pending.data,pending.caution));
          pending=undefined;
          return;
        }
        if(!t||t.id!==pending.tid||t.pending||!['done','error','paused'].includes(t.state))return home(p,t);
        const data=collect(root,p,t);
        const stamp=new Date().toISOString().replace(/[-:.]/g,'').slice(0,15);
        const saved=await invoke('portable_save',{name:'herness-'+pending.kind+'-'+stamp+'.json',data});
        if(saved&&root===current()){
          pending=undefined;
          modal.close();
          notice('Файл сохранён. Открой его в Herness на втором компьютере.');
        }
      }catch(error){
        const field=root.querySelector('.portable-error');
        if(!field)throw error;
        field.textContent=error.message||String(error);
      }finally{root.ariaBusy='false'}
      return;
    }
    pending=undefined;
    menu('Между компьютерами',paragraph('Подготовка данных…'));
    const root=current();
    if(cmd==='portable-import'){
      const raw=await invoke('portable_open');
      if(root!==current()||project()?.id!==p.id)return;
      if(raw===null)return home(p,t);
      const data=parse(raw),git=await gitInfo(p);
      if(root===current()&&project()?.id===p.id)preview(p,data,git);
      return;
    }
    const kind=cmd.slice('portable-'.length);
    if(!Object.hasOwn(labels,kind)||!t||t.pending||!['done','error','paused'].includes(t.state)||(kind==='report'&&t.portable?.kind!=='check'))return home(p,t);
    const git=await gitInfo(p);
    if(root===current()&&project()?.id===p.id&&task()?.id===t.id)compose(kind,p,t,git);
  }
  return async cmd=>{
    try{await dispatch(cmd)}
    catch(error){menu('Передача не завершена',paragraph(esc(error.message||String(error)))+actions('portable-open','К передаче','close','Закрыть'))}
  }
})();
