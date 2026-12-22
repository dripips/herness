import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850}})
const errors=[]
page.setDefaultTimeout(4000)
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})

// Keep state and notification requests local to this isolated test page, even across reloads.
await page.addInitScript(()=>{
 let finish
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(n,d)=>{
  switch(n){
   case 'inspect':return {auth:'chatgpt',models:['gpt-6.2-sol']}
   case 'load_state':return JSON.parse(sessionStorage.getItem('saved')||'{}')
   case 'save_state':sessionStorage.setItem('saved',JSON.stringify(d.data));return
   case 'list_skills':return []
   case 'choose_folder':return {name:'Sample',cwd:'/tmp/Sample'}
   case 'desktop_notify':{
    const sent=JSON.parse(sessionStorage.getItem('sent')||'[]')
    sent.push(d)
    sessionStorage.setItem('sent',JSON.stringify(sent))
    return
   }
   case 'launch':{
    const i=Number(sessionStorage.getItem('turn')||0)+1
    sessionStorage.setItem('turn',String(i))
    const thread='test-thread-'+i
    d.events.onmessage({kind:'thread',thread})
    if(i===2)throw Error('Ошибка второй задачи')
    if(i===4){
     await new Promise(resolve=>{
      finish=resolve
      d.events.onmessage({kind:'question',key:'q1',questions:[
       {id:'format',header:'Формат',question:'В каком формате вернуть результат?',isOther:true,options:[]}
      ]})
     })
     d.events.onmessage({kind:'resolved',key:'q1'})
    }
    return {thread,text:'Результат '+i,tokens:50}
   }
   case 'stop':finish?.();return
   default:throw Error('Unexpected host call: '+n)
  }
 }}}
})

const dialog=page.locator('dialog[open]')
const rows=dialog.locator('.inbox-row')
const click=async cmd=>{
 const root=await dialog.isVisible()?dialog:page
 await root.locator('[data-do="'+cmd+'"]:visible').first().click()
}
const send=async(text,state)=>{
 await page.fill('#input',text)
 await page.press('#input','Enter')
 await page.locator('.status.'+state).waitFor()
}
const sent=()=>page.evaluate(()=>JSON.parse(sessionStorage.getItem('sent')||'[]'))
const saved=()=>page.evaluate(()=>JSON.parse(sessionStorage.getItem('saved')))
const waitForEvents=n=>page.waitForFunction(count=>JSON.parse(sessionStorage.getItem('saved')||'{}').inbox?.length===count,n)
const device='Мой ПК <b>Тест</b> "A" & Mac'
const first='Задача <em>раз</em> & "два"'
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await page.locator('.welcome').waitFor()
 await click('folder')
 await page.locator('.left [data-do="inbox-open"]').click()
 await dialog.locator('.inbox-empty').waitFor()
 await click('inbox-settings')
 assert.equal(await dialog.locator('[data-do="inbox-pref:desktop"]').getAttribute('aria-checked'),'false')
 await click('inbox-rename')
 await page.fill('#inbox-device-name',device)
 await click('inbox-save-name')
 await dialog.locator('[data-do="inbox-rename"]').waitFor()
 assert.equal(await dialog.locator('.inbox-device b').textContent(),device)
 assert.equal(await dialog.locator('.inbox-device b b').count(),0)
 await click('close')

 await send(first,'done')
 await waitForEvents(1)
 assert.deepEqual(await sent(),[])
 await page.locator('.top [data-do="inbox-open"]').click()
 assert.equal(await rows.count(),1)
 assert((await rows.innerText()).includes(first))
 assert.equal(await rows.locator('em').count(),0)
 await click('inbox-filter:waiting')
 assert.equal(await rows.count(),0)
 await click('inbox-filter:unread')
 await rows.locator('[data-do^="inbox-toggle:"]').click()
 assert.equal(await rows.count(),0)
 await click('inbox-filter:all')
 await rows.locator('[data-do^="inbox-toggle:"]').click()
 assert.equal(await dialog.locator('.inbox-row.unread').count(),1)
 await click('inbox-settings')
 await click('inbox-pref:desktop')
 await click('close')
 await page.reload()
 await page.locator('.status.done').waitFor()
 assert.equal((await saved()).inboxSettings.name,device)
 await click('inbox-open')
 assert.equal(await dialog.locator('.inbox-device b').textContent(),device)
 await click('inbox-settings')
 assert.equal(await dialog.locator('[data-do="inbox-pref:desktop"]').getAttribute('aria-checked'),'true')
 await click('close')

 await click('new')
 await send('Вторая задача','error')
 await waitForEvents(2)
 assert.deepEqual(await sent(),[{kind:'error'}])
 await click('inbox-open')
 assert.equal(await rows.count(),2)
 await rows.filter({hasText:first}).locator('.inbox-link').click()
 await page.locator('.status.done').waitFor()
 assert.equal(await page.locator('.heading h1').textContent(),first)
 await click('inbox-open')
 await click('inbox-filter:unread')
 assert.equal(await rows.count(),1)
 assert((await rows.innerText()).includes('Вторая задача'))
 await click('inbox-read-all')
 assert.equal(await rows.count(),0)
 await click('inbox-settings')
 await click('inbox-pref:questionsOnly')
 await click('close')
 await page.reload()
 await page.locator('.status.done').waitFor()
 const state=await saved()
 assert(state.inboxSettings.questionsOnly)
 assert(state.inbox.every(e=>e.read))
 await click('new')
 await send('Третья задача','done')
 await waitForEvents(3)
 assert.deepEqual(await sent(),[{kind:'error'}])

 await click('new')
 await send('Четвёртая задача','waiting')
 await waitForEvents(4)
 assert.deepEqual(await sent(),[{kind:'error'},{kind:'question'}])
 await click('inbox-open')
 await click('inbox-filter:waiting')
 assert.equal(await rows.count(),1)
 assert((await rows.innerText()).includes('Четвёртая задача'))
 await click('inbox-read-all')
 assert.equal(await rows.count(),1,'Reading a question does not resolve it')
 await rows.locator('.inbox-link').click()
 await page.getByText('В каком формате вернуть результат?',{exact:false}).first().waitFor()
 assert.deepEqual(errors,[])
 console.log('Inbox with simulated host: passed')
}catch(error){
 console.error(errors,(await page.locator('body').innerText()).slice(-900))
 throw error
}finally{
 await browser.close()
}
