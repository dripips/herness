// The only srcdoc we load is this empty, trusted document. The parent can
// address the document for scrolling, but the sandbox never permits scripts,
// forms, downloads, popups or top navigation. Keep the desktop CSP intact.
const deskFrameShell=`<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; object-src 'none'; frame-src 'none'">
<meta name="referrer" content="no-referrer"></head><body></body></html>`

function createDeskFrame(parent,onReady){
 const frame=document.createElement('iframe')
 frame.title='Просмотр HTML'
 frame.setAttribute('sandbox','allow-same-origin')
 frame.referrerPolicy='no-referrer'
 frame.onload=()=>{
  if(!frame.isConnected||!frame.contentDocument?.querySelector('meta[http-equiv]'))return
  onReady(frame.contentDocument)
 }
 frame.srcdoc=deskFrameShell
 parent.replaceChildren(frame)
 return frame
}

// Only ordinary project images are resolved. The frame policy also blocks
// network loads for CSS constructs we don't recognise, including @import.
async function deskCss(text,base,assets){
 const css=text.replace(/@import\s*(?:url\s*\([^)]*\)|"[^"]*"|'[^']*')[^;{}]*;?/gi,'')
 const refs=/url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")]*))\s*\)/gi
 let output='',at=0
 for(const m of css.matchAll(refs)){
  const src=(m[1]??m[2]??m[3]).trim()
  if(src.startsWith('#')||/^data:font\/[\w.+-]+;base64,[a-z0-9+/=]+$/i.test(src))continue
  const data=await assets.image(src,base)
  output+=css.slice(at,m.index)+(data?'url("'+data+'")':'none')
  at=m.index+m[0].length
 }
 return output+css.slice(at)
}

async function renderDeskHtml(text,path,assets){
 // Inert document with no browsing context. Never parse markup from a
 // project in the live application or set it as a frame URL.
 const source=document.implementation.createHTMLDocument('')
 source.documentElement.innerHTML=text
 const styles=[]
 for(const el of source.querySelectorAll('style, link[rel~="stylesheet" i]')){
  let css=el.textContent,base=path
  if(el.localName==='link'){
   const asset=await assets.style(el.getAttribute('href'),path)
   if(!asset)continue
   css=asset.text;base=asset.path
  }
  styles.push({css:await deskCss(css,base,assets),media:el.getAttribute('media')})
 }
 for(const el of source.querySelectorAll('script,style,link,meta,base,object,embed,iframe,frame,template,noscript,svg use,svg image,svg animate,svg animateMotion,svg set'))el.remove()
 for(const el of source.querySelectorAll('[src],[srcset],[href],[poster],[background],[style]')){
  if(el.localName==='a'&&el.hasAttribute('href')){
   el.setAttribute('data-preview-href',el.getAttribute('href'))
   el.setAttribute('role','link')
   el.setAttribute('tabindex','0')
  }
  const image=el.localName==='img'?el.getAttribute('src'):null
  for(const name of ['src','srcset','href','poster','background'])el.removeAttribute(name)
  if(image){
   const data=await assets.image(image,path)
   if(data)el.setAttribute('src',data)
   else if(!el.getAttribute('alt'))el.setAttribute('alt',deskBase(image).slice(0,100))
  }
  if(el.hasAttribute('style'))el.setAttribute('style',await deskCss(el.getAttribute('style'),path,assets))
 }
 const body=DOMPurify.sanitize(source.body,{
  RETURN_DOM_FRAGMENT:true,USE_PROFILES:{html:true,svg:true},
  FORBID_TAGS:['style','script','base','meta','link','form','iframe','object','embed','template','foreignObject','audio','video','source','track','use','image','animate','set'],
  FORBID_ATTR:['srcdoc','srcset','href','xlink:href','target','action','formaction','autofocus','name','contenteditable','accesskey','ping','download','is','popover','autoplay'],
  ALLOW_DATA_ATTR:false,ADD_ATTR:['data-preview-href']
 })
 // Keep form-like layouts visible without accepting input in an offline preview.
 for(const field of body.querySelectorAll('input,textarea,select,button'))field.disabled=true
 return doc=>{
  for(const style of doc.head.querySelectorAll('style'))style.remove()
  for(const {css,media} of styles){
   const style=doc.createElement('style')
   if(media)style.media=media
   style.textContent=css
   doc.head.append(style)
  }
  for(const [src,dest] of [[source.documentElement,doc.documentElement],[source.body,doc.body]]){
   for(const name of ['lang','dir','class','id','style']){
    if(src.hasAttribute(name))dest.setAttribute(name,src.getAttribute(name))
    else dest.removeAttribute(name)
   }
  }
  doc.body.replaceChildren(doc.importNode(body,true))
  for(const a of doc.querySelectorAll('a[data-preview-href]')){
   a.style.cursor='pointer'
   if(!a.title)a.title=a.dataset.previewHref
  }
 }
}
