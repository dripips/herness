// Keep Markdown inert until the workbench resolves local assets and links.
// Never pass this document through the chat renderer or app action handlers.
function renderDeskMarkdown(text){
 const template=document.createElement('template')
 template.innerHTML=marked.parse(text,{gfm:true,breaks:false})
 const safe=DOMPurify.sanitize(template.content,{
  RETURN_DOM_FRAGMENT:true,ALLOW_DATA_ATTR:false,ALLOW_ARIA_ATTR:false,
  ALLOWED_TAGS:['p','div','span','br','hr','b','i','s','u','strong','em','del','ins','sup','sub','mark',
   'h1','h2','h3','h4','h5','h6','blockquote','ul','ol','li','input','dl','dt','dd',
   'pre','code','kbd','samp','var','details','summary','a','img','figure','figcaption',
   'table','caption','thead','tbody','tfoot','th','tr','td'],
  ALLOWED_ATTR:['href','src','title','alt','class','align','start','checked','type','open','colspan','rowspan','width']
 })
 // Strip active URLs before adoption into the WebView, even for raw HTML.
 for(const el of safe.querySelectorAll('[href],[src]')){
  const href=el.getAttribute('href'),src=el.getAttribute('src')
  el.removeAttribute('href')
  el.removeAttribute('src')
  if(el.localName==='a'&&href){
   el.dataset.previewHref=href
   el.setAttribute('role','link')
   el.tabIndex=0
   if(!el.title)el.title=href
  }
  if(el.localName==='img'&&src)el.dataset.previewSrc=src
 }
 for(const el of safe.querySelectorAll('[class],[width],[align]')){
  const language=el.localName==='code'&&el.className.match(/^language-([\w+#.-]{1,32})$/)
  if(language&&el.parentElement?.localName==='pre')el.parentElement.dataset.language=language[1]
  el.removeAttribute('class')
  if(el.localName!=='img'||!/^\d{1,4}$/.test(el.getAttribute('width')))el.removeAttribute('width')
  if(!/^(left|center|right)$/.test(el.getAttribute('align'))||el.localName==='img')el.removeAttribute('align')
 }
 for(const input of safe.querySelectorAll('input')){
  if(input.type!=='checkbox')input.remove()
  else input.disabled=true
 }
 const article=document.createElement('article')
 article.className='desk-markdown'
 article.append(safe)
 const anchors=new Map()
 for(const heading of article.querySelectorAll('h1,h2,h3,h4,h5,h6')){
  const base=heading.textContent.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu,'').replace(/\s/g,'-')||'section'
  let suffix=anchors.get(base)||0,id=base
  while(anchors.has(id))id=base+'-'+(++suffix)
  anchors.set(id,0)
  anchors.set(base,suffix)
  heading.id=id
 }
 const alertNames={NOTE:'Примечание',TIP:'Совет',IMPORTANT:'Важно',WARNING:'Предупреждение',CAUTION:'Внимание'}
 for(const quote of article.querySelectorAll('blockquote')){
  const first=quote.firstElementChild,lead=first?.firstChild
  if(first?.localName!=='p'||lead?.nodeType!==Node.TEXT_NODE)continue
  const tag=lead.data.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\n|$)/)
  if(!tag)continue
  lead.deleteData(0,tag[0].length)
  quote.dataset.alert=tag[1]
  const label=document.createElement('strong')
  label.textContent=alertNames[tag[1]]
  quote.prepend(label)
 }
 for(const block of article.querySelectorAll('pre')){
  if(!block.querySelector(':scope > code'))continue
  const button=document.createElement('button')
  button.type='button'
  button.dataset.previewCopy=''
  button.setAttribute('aria-label','Скопировать код')
  button.title='Скопировать код'
  block.prepend(button)
 }
 for(const table of article.querySelectorAll('table')){
  const wrapper=document.createElement('div')
  wrapper.className='md-table'
  table.replaceWith(wrapper)
  wrapper.append(table)
 }
 return article
}
