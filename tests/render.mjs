import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850},locale:'ru-RU'})
page.setDefaultTimeout(7500)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',e=>{if(e.type()==='error')errors.push(e.text())})
await page.route(/^https?:/,r=>r.abort())
await page.addInitScript(()=>{
 const tasks=Array.from({length:220},(_,i)=>({
  id:'QA-'+String(i+1).padStart(3,'0'),title:'Задача '+(i+1),access:'project',state:'done',log:[],thread:'local-'+i,
  messages:Array.from({length:i?1:150},(_,j)=>[
   {role:'user',text:'Запрос '+j,time:'10:00'},
   {role:'assistant',model:'gpt-6.2-sol',time:'10:01',runId:'qa-'+i+'-'+j,
    text:'### Проверка '+j+'\n\n**Готово**\n\n- Проверка входа\n- Проверка выхода\n\n'+
    '| Сценарий | Результат |\n|---|---|\n| Склад | Успех |\n\n'+
    '<b title="drop">Сохранить текст</b><script>window.unexpected=true</script>'}
  ]).flat()
 }))
 const fixture={pid:'p',mode:'auto',projects:[{id:'p',name:'Демо',code:'QA',cwd:'/fixture/qa',memo:[],pinned:[],counter:tasks.length,sel:tasks[0].id,tasks}]}
 const h=window.host={runs:[],reads:0,links:[],finish:(text='Готово **снова**')=>h.runs.at(-1).resolve({thread:'local-0',text,tokens:100})}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return fixture
   case 'save_state':h.saved=d.data;return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36},models:['gpt-6.2-sol']}
   case 'graph_refresh':return {ready:true,hits:[]}
   case 'memory_find':return {hits:[],total:0,count:0,next:null,graph:{ready:true,hits:[]}}
   case 'list_skills':return []
   case 'launch':return new Promise(resolve=>h.runs.push({...d,resolve}))
   case 'generated_recover':return [{runId:'qa-0-149',generated:[{id:'a'.repeat(64),width:24,height:24}]}]
   case 'generated_links':
    h.links.push(d.runIds)
    return [{runId:d.runIds[0],generated:[{id:'b'.repeat(64),width:32,height:32}]}]
   case 'generated_read':h.reads++;return document.createElement('canvas').toDataURL()
   default:throw Error(cmd)
  }
 }}}
})
const loc=s=>page.locator(s)
const click=cmd=>loc('[data-do="'+cmd+'"]:visible').first().click()
const input=loc('#input')
const send=async text=>{await input.fill(text);await input.press('Enter')}
const atEnd=()=>page.waitForFunction(()=>{const box=document.querySelector('.conversation');return box.scrollHeight-box.scrollTop-box.clientHeight<2})
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await input.waitFor()
 assert.equal(await loc('.prose').count(),150)
 assert.equal(await loc('.prose table').count(),150)
 assert.equal(await loc('.prose [title],.prose script').count(),0)
 assert.equal(await page.evaluate(()=>window.unexpected),undefined)
 await click('more');await click('recover-art')
 await loc('.generated-preview img').waitFor()
 const first=await loc('.prose').first().elementHandle()
 const image=await loc('.generated-preview img').elementHandle()
 await send('Покажи список изменённых файлов')
 await page.waitForFunction(()=>host.runs.length===1)
 assert.equal(await first.evaluate(el=>el.isConnected),true)
 assert.equal(await image.evaluate(el=>el.isConnected),true)
 assert.equal(await page.evaluate(()=>host.runs[0].req.thread),'local-0')
 // Count DOM writes rather than imposing a machine-dependent time threshold.
 const writes=await page.evaluate(async()=>{
  const stream=document.querySelector('#stream')
  let writes=0
  const observer=new MutationObserver(records=>writes+=records.length)
  observer.observe(stream,{characterData:true,childList:true,subtree:true})
  const emit=host.runs[0].events.onmessage
  emit({kind:'delta',text:'Начало '})
  if(stream.textContent!=='Начало ')throw Error('First token delayed')
  for(let i=0;i<300;i++)emit({kind:'delta',text:'<b>фрагмент</b> '})
  for(let i=0;i<40;i++)emit({kind:'activity',type:'command',id:'cmd'+i,text:'Проверка '+i,state:'done'})
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
  observer.disconnect()
  return writes
 })
 assert.ok(writes<=2,'One immediate token and one batched frame, got '+writes)
 assert.equal(await loc('#stream').textContent(),'Начало '+'<b>фрагмент</b> '.repeat(300))
 assert.equal(await loc('#stream b').count(),0)
 assert.equal(await loc('.live-row').count(),40)
 await atEnd()
 await loc('.conversation').evaluate(el=>el.scrollTop=0)
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
 await page.evaluate(async()=>{
  host.runs[0].events.onmessage({kind:'delta',text:'Дополнение'})
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
 })
 assert.equal(await loc('.conversation').evaluate(el=>el.scrollTop),0)
 await send('Ещё одно сообщение')
 await loc('.followup').waitFor()
 await input.fill('Неотправленный черновик')
 await page.evaluate(()=>host.finish())
 await page.waitForFunction(()=>host.runs.length===2)
 assert.equal(await loc('#stream').textContent(),'')
 await page.evaluate(()=>host.finish())
 await loc('.status.done').waitFor()
 assert.equal(await first.evaluate(el=>el.isConnected),true)
 assert.equal(await image.evaluate(el=>el.isConnected),true)
 assert.equal(await page.evaluate(()=>host.reads),1)
 assert.equal(await input.inputValue(),'Неотправленный черновик')
 assert.equal(await loc('.prose').count(),152)
 assert.equal(await loc('.prose').last().locator('strong').innerText(),'снова')
 assert.equal(await page.evaluate(()=>host.saved.projects[0].tasks[0].messages.length),304)
 await click('task:QA-002')
 assert.equal(await loc('.prose').count(),1)
 assert.equal(await loc('.generated-preview').count(),0)
 await click('task:QA-001')
 assert.equal(await loc('.prose').count(),152)
 assert.equal(await input.inputValue(),'Неотправленный черновик')
 // A reply may acquire a gallery after the Markdown was already painted.
 await send('Нарисуй схему')
 await page.waitForFunction(()=>host.runs.length===3)
 await page.evaluate(()=>host.finish('**Схема** [Открыть файл](/fixture/generated_images/local-0/image.png)'))
 await loc('.prose').last().locator('.generated-preview img').waitFor()
 assert.equal(await loc('.generated-preview').count(),2)
 assert.equal(await loc('.prose').last().locator('strong').innerText(),'Схема')
 assert.doesNotMatch(await loc('.prose').last().innerText(),/Открыть файл/)
 assert.equal(await page.evaluate(()=>host.links.length),1)
 assert.deepEqual(errors,[])
 console.log('Long chat history reuse, Markdown sanitization, generated images, streaming, scroll and queue passed')
}catch(e){console.error(errors);throw e}
finally{await browser.close()}
