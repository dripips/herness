const $=s=>document.querySelector(s);
const modal=$('#modal');
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon=(name,size=17)=>`<svg width="${size}" height="${size}" class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const ib=(cmd,ico,label,cls='')=>`<button data-do="${cmd}" title="${esc(label)}" aria-label="${esc(label)}" class="ib ${cls}">${icon(ico,18)}</button>`;
const now=()=>new Date().toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
const mark=(id,size=22)=>{
 let rays=(n,r,w)=>Array.from({length:n},(_,i)=>`<path d="M16 ${r}V2" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" transform="rotate(${i*360/n} 16 16)"/>`).join('');
 const svg={
 logo:'<path d="M0 26 9 5h7L7 26zm10 0 5-12h7l-5 12zm9 0 9-21h7l-9 21z" fill="currentColor"/>',
 lead:Array.from({length:10},(_,i)=>`<path fill="currentColor" d="M16 14Q20 -1 25 4Q26 8 16 14" transform="rotate(${i*36} 16 16)"/>`).join('')+'<circle cx="16" cy="16" r="5" fill="currentColor"/>',
 astra:'<path fill="currentColor" d="M16 0c2 11 5 14 16 16-11 2-14 5-16 16C14 21 11 18 0 16 11 14 14 11 16 0"/>',
 sol:rays(12,9,2.4)+'<circle cx="16" cy="16" r="6.8" fill="currentColor"/>',
 luna:'<path d="M27 21A13.5 13.5 0 0 1 11 3a13.9 13.9 0 1 0 16 18" fill="currentColor"/><path fill="currentColor" d="m22 3 1.8 5.2L29 10l-5.2 1.8L22 17l-1.8-5.2L15 10l5.2-1.8z"/>',
 terra:'<g stroke="currentColor" stroke-width="2" fill="none"><circle cx="16" cy="16" r="13"/><ellipse cx="16" cy="16" rx="6" ry="13"/><path d="M4 13h24M4 19h24"/></g>'
 };
 return `<svg class="mark ${id}" aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 ${id==='logo'?35:32} 32">${svg[id]}</svg>`;
};
function notice(text){
 const el=$('#toast')
 // A modal lives in the browser's top layer, above any workspace z-index.
 if(modal.open)modal.append(el)
 el.textContent=text
 el.classList.add('visible')
 clearTimeout(toastTimer)
 toastTimer=setTimeout(()=>el.classList.remove('visible'),3200)
}

// showModal restores focus itself unless the workspace was redrawn underneath it.
let dialogTrigger
function releaseDialogNotice(){
 const el=modal.querySelector('#toast')
 if(el)document.body.append(el)
}
modal.addEventListener('close',()=>{
 if(modal.open)return
 releaseDialogNotice()
 const trigger=dialogTrigger
 dialogTrigger=null
 if(!trigger||document.activeElement!==document.body)return
 const button=[...document.querySelectorAll('#workspace [data-do]')].find(b=>b.dataset.do===trigger&&b.getClientRects().length&&!b.disabled)
 const target=button||$('#input')
 target?.focus({preventScroll:true})
})
modal.addEventListener('keydown',e=>{
 if(e.key!=='Tab'||e.ctrlKey||e.altKey||e.metaKey||e.defaultPrevented)return
 const controls=[...modal.querySelectorAll('button,input,textarea,select,summary,a[href],[tabindex]')]
  .filter(el=>el.tabIndex>=0&&!el.disabled&&el.getClientRects().length)
 const first=controls[0],last=controls.at(-1)
 if(first&&e.target===(e.shiftKey?first:last)){
  e.preventDefault()
  const next=e.shiftKey?last:first
  next.focus()
 }
})
function popup(title,html,wide=false){
 if(!modal.open)dialogTrigger=document.activeElement?.dataset.do
 releaseDialogNotice()
 modal.className=wide?'wide':'';
 modal.innerHTML=`<header><h2 id="modal-heading">${esc(title)}</h2>${ib('close','x','Закрыть')}</header><section class="content">${html}</section>`;
 // A final action row stays reachable while the form above it scrolls.
 const content=modal.querySelector('.content')
 const last=content.lastElementChild
 if(last?.matches('.end'))modal.append(last)
 else if(last?.matches('button.primary')){
  const footer=document.createElement('div')
  footer.className='end'
  footer.append(last)
  modal.append(footer)
 }
 if(!modal.open)modal.showModal();
 modal.scrollTop=0
 const field=content.querySelector('input:not([type]),input[type=text],input[type=search],textarea:not([readonly])')
 let initial=field?.getClientRects().length&&!field.disabled?field:modal.querySelector('header .ib')
 if(!content.querySelector('button,input,textarea,select,summary,a[href]')&&content.scrollHeight>content.clientHeight){
  content.tabIndex=0
  initial=content
 }
 initial.focus({preventScroll:true})
}
const paragraph=s=>`<p class="note">${s}</p>`;
const option=(cmd,name,hint='',ico='chevron-right',end='')=>`<button class="option" data-do="${cmd}">${ico?icon(ico):''}<span>${name}${hint?`<small>${hint}</small>`:''}</span>${end||icon('chevron-right',15)}</button>`;
const pair=(n,v)=>`<div class="pair"><strong>${n}</strong><p>${v}</p></div>`;
const action=(cmd,txt)=>`<button class="primary" data-do="${cmd}">${txt}</button>`;
const actions=(yes,l,skip,r)=>`<div class="end"><button class="plain" data-do="${skip}">${r}</button>${action(yes,l)}</div>`;
