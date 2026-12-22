import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850}})
const errors=[]
page.setDefaultTimeout(3500)
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
await page.addInitScript(()=>{
 const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
 const text=(name,text,id)=>({id:id.repeat(32),name,kind:'text',size:new TextEncoder().encode(text).length,text})
 const fixture=window.fixture={png,launch:[],received:[],choose:[
  {...text('Инструкция.docx','Сверить строки таблицы','a'),size:200000},
  text('Лишний.txt','Убрать из запроса','b')
 ]}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return {pid:'one',projects:[{id:'one',code:'PRO',counter:1,name:'Sample',cwd:'/tmp/sample',tasks:[
    {id:'PRO-001',title:'Соседняя задача',log:[],messages:[],state:'done',access:'project'}
   ],memo:[],pinned:[]}]}
   case 'save_state':fixture.saved=JSON.stringify(d.data);return
   case 'inspect':return {auth:'chatgpt',models:['gpt-6.2-sol','gpt-6.3-astra','gpt-6-luna','gpt-6.1-terra']}
   case 'list_skills':return []
   case 'choose_attachments':return fixture.choose
   case 'paste_attachment':{
    fixture.received.push(d)
    if(d.base64===png)return {id:'c'.repeat(32),name:d.name,kind:'image',size:atob(png).length,preview:'data:image/png;base64,'+png}
    const bytes=Uint8Array.from(atob(d.base64),c=>c.charCodeAt(0))
    return text(d.name,new TextDecoder().decode(bytes),'d')
   }
   case 'launch':
    fixture.launch.push(d.req)
    if(fixture.hold)await new Promise(resolve=>{fixture.release=resolve})
    return {thread:'test-'+d.id,text:'Завершено',tokens:100}
   default:throw Error(cmd)
  }
 }}}
})
const click=cmd=>page.locator((cmd==='close'?'dialog ':'')+'[data-do="'+cmd+'"]:visible').first().click()
const count=n=>page.waitForFunction(n=>document.querySelectorAll('#attachments .attach-chip').length===n,n)
const input=page.locator('#input')
const drop=(name,body)=>page.evaluate(([name,body])=>{
 const dataTransfer=new DataTransfer()
 dataTransfer.items.add(new File([body],name,{type:'text/plain'}))
 return document.body.dispatchEvent(new DragEvent('drop',{dataTransfer,bubbles:true,cancelable:true}))
},[name,body])
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await input.fill('Сопоставь документы')
 await click('attach-pick');await count(2)
 await click('attach-remove:1');await count(1)
 const pasted=await input.evaluate(el=>{
  const clipboardData=new DataTransfer()
  clipboardData.setData('text/plain','file:///private/example.png')
  const send=()=>el.dispatchEvent(new ClipboardEvent('paste',{clipboardData,cancelable:true,bubbles:true}))
  const plain=send()
  const bytes=Uint8Array.from(atob(window.fixture.png),c=>c.charCodeAt(0))
  clipboardData.items.add(new File([bytes],'Снимок.png',{type:'image/png'}))
  return [plain,send()]
 })
 assert.deepEqual(pasted,[true,false])
 await count(2)
 assert.equal(await input.inputValue(),'Сопоставь документы')
 assert.equal(await page.evaluate(()=>window.fixture.received[0].base64===window.fixture.png),true)
 await click('attach-preview:1')
 await page.waitForFunction(()=>document.querySelector('dialog img')?.naturalWidth===1)
 await click('close')
 const code='const подпись = "<b>Отчёт</b>"'
 assert.equal(await drop('проба.js',code),false)
 await count(3)
 await click('attach-preview:2')
 assert.equal(await page.locator('dialog pre').textContent(),code)
 assert.equal(await page.locator('dialog pre b').count(),0)
 await click('close')
 await click('task:PRO-001');await count(0)
 assert.equal(await input.inputValue(),'')
 await click('new');await count(3)
 assert.equal(await input.inputValue(),'Сопоставь документы')
 await page.evaluate(()=>{window.fixture.choose=[]})
 await click('attach-pick');await count(3)
 await page.evaluate(()=>{window.fixture.choose=Array(4).fill({kind:'text',id:'f'.repeat(32),name:'Файл',size:1,text:'1'})})
 await click('attach-pick')
 await page.locator('#toast').filter({hasText:'6 файлов'}).waitFor()
 await count(3)
 await drop('Первый.txt','я'.repeat(40000));await count(4)
 await drop('Второй.txt','я'.repeat(40000))
 await page.locator('#toast').filter({hasText:'140 КБ'}).waitFor()
 await count(4);await click('attach-remove:3')
 await drop('Большой.txt','я'.repeat(52000))
 await page.locator('#toast').filter({hasText:'100 КБ'}).waitFor()
 await count(3)
 for(const [width,height] of [[1120,700],[760,590],[1340,850]]){
  await page.setViewportSize({width,height})
  assert.equal(await page.evaluate(()=>document.querySelector('.compose').scrollWidth<=document.querySelector('.compose').clientWidth),true)
 }
 await click('send');await page.locator('.status.done').waitFor()
 const [req]=await page.evaluate(()=>window.fixture.launch)
 assert.deepEqual(req.images,['c'.repeat(32)])
 assert(req.prompt.includes('Сверить строки таблицы'))
 assert(req.prompt.includes(JSON.stringify(code)))
 assert(!req.prompt.includes('Убрать из запроса'))
 assert(!req.prompt.includes('file:///'))
 await count(0)
 // Changing the destination moves the whole draft, including a file-only draft.
 await click('new')
 await drop('переезд.md','Перенесённый файл');await count(1)
 await click('target');await click('targetSet:PRO-001');await count(1)
 await click('new');await count(0)
 await click('task:PRO-001');await count(1)
 await page.evaluate(()=>{window.fixture.hold=true})
 await click('send');await page.waitForFunction(()=>window.fixture.release!==undefined)
 // Withdraw and resubmit while another task owns the folder lock.
 await click('new')
 await page.evaluate(()=>{window.fixture.choose=[
  {id:'e'.repeat(32),kind:'image',size:68,name:'Окно.png',preview:'data:image/png;base64,'+window.fixture.png},
  {id:'f'.repeat(32),kind:'text',size:32,name:'Правила.md',text:'Вложение очереди'}
 ]})
 await click('attach-pick');await count(2)
 await input.fill('Сверь правила')
 await click('send');await page.locator('.status.queued').waitFor()
 await click('withdraw');await count(2)
 assert.equal(await input.inputValue(),'Сверь правила')
 await click('send');await page.locator('.status.queued').waitFor()
 await click('new')
 await drop('отдельно.md','Независимый материал');await count(1)
 await input.fill('Разбери материал')
 await click('send');await page.locator('.status.queued').waitFor()
 const pending=await page.evaluate(()=>({count:window.fixture.launch.length,saved:window.fixture.saved}))
 assert.equal(pending.count,2)
 assert(!pending.saved.includes('Вложение очереди')&&!pending.saved.includes('data:image/'))
 await page.evaluate(()=>{window.fixture.hold=false;window.fixture.release()})
 await page.locator('.status.done').waitFor()
 const [moved,queued,last]=await page.evaluate(()=>window.fixture.launch.slice(1))
 assert(moved.prompt.includes('Перенесённый файл'))
 assert.deepEqual(queued.images,['e'.repeat(32)])
 assert(queued.prompt.includes('Вложение очереди')&&!queued.prompt.includes('Независимый материал'))
 assert.deepEqual(last.images||[],[])
 assert(last.prompt.includes('Независимый материал')&&!last.prompt.includes('Вложение очереди'))
 assert.deepEqual(errors,[])
 console.log('Attachment drafts, clipboard, drop, limits, queue and Codex request with simulated host: passed')
}catch(e){console.error(errors,await page.locator('body').innerText().then(s=>s.slice(-600)));throw e}
finally{await browser.close()}
