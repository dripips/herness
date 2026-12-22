import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1290,height:840},locale:'ru-RU'})
page.setDefaultTimeout(4500)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
page.on('request',req=>{if(/^https?:/.test(req.url()))errors.push(req.url())})
await page.addInitScript(()=>{
 const fixture={pid:'p',mode:'auto',projects:[{id:'p',cwd:'/parcel',name:'ParcelLab',code:'LAB',counter:0,tasks:[],memo:[],pinned:[]}]}
 const host=window.host={read:[],saved:[],runs:[],recover:[],links:[]}
 const image={id:'a'.repeat(64),width:640,height:400}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return JSON.parse(sessionStorage.saved||'null')||fixture
   case 'save_state':sessionStorage.saved=JSON.stringify(d.data);return
   case 'inspect':return {auth:'chatgpt',models:['gpt-6.1-terra'],modelInfo:[{id:'gpt-6.1-terra',description:'Visual model',inputModalities:['text','image']}],limits:{usedPercent:20}}
   case 'list_skills':return []
   case 'estimate_tokens':return 110
   case 'launch':{
    host.runs.push(d.req)
    const update=state=>d.events.onmessage({kind:'activity',type:'tool',id:'art1',text:'Создание изображения',state})
    update('running')
    await new Promise(resolve=>{host.finish=resolve})
    update('done')
    return {thread:'threadA',text:'Изображение готово.',tokens:100*host.runs.length,generated:[image]}
   }
   case 'generated_links':host.links.push(d);return [{runId:d.runIds[0],generated:[image]}]
   case 'generated_read':{
    host.read.push(d)
    const canvas=document.createElement('canvas')
    canvas.width=640;canvas.height=400
    const c=canvas.getContext('2d')
    c.fillStyle='#15394b';c.fillRect(0,0,640,400);c.fillStyle='#c8f2d6'
    c.beginPath();c.arc(320,200,100,0,Math.PI*2);c.fill()
    return canvas.toDataURL()
   }
   case 'generated_save':host.saved.push(d);return true
   case 'generated_recover':{
    host.recover.push(d)
    const runId=JSON.parse(sessionStorage.saved).projects[0].tasks[0].messages.at(-1).runId
    return [{runId,generated:[image,{...image,id:'b'.repeat(64)},{id:'invalid'}]}]
   }
   default:throw Error(cmd)
  }
 }}}
})
const click=key=>page.locator('[data-do="'+key+'"]:visible').first().click()
const snap=async key=>{if(process.env.SHOTS)await page.screenshot({path:resolve(process.env.SHOTS,'art-'+key+'.png'),animations:'disabled'})}
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 const input=page.locator('#input')
 await input.fill('Сгенерируй изображение')
 await input.press('Enter')
 await page.locator('.generating .active').waitFor()
 assert.match(await page.locator('#job-label').innerText(),/Создаю изображение/)
 await snap('live')
 await page.evaluate(()=>host.finish())
 await page.locator('.generated-preview img').waitFor()
 assert.equal(await page.locator('.generated-preview img').count(),1)
 await snap('result')
 assert.equal(await page.evaluate(()=>sessionStorage.saved.includes('data:image')),false)
 const m=await page.evaluate(()=>JSON.parse(sessionStorage.saved).projects[0].tasks[0].messages.at(-1))
 assert.equal(m.effort,'medium')
 assert.equal(m.usage,100)
 assert.ok(m.timings.prepareMs>=0&&m.timings.firstMs>=m.timings.prepareMs&&m.timings.totalMs>=m.timings.firstMs)
 await page.reload()
 await page.locator('.generated-preview img').waitFor()
 await page.locator('.generated-preview').click()
 await page.locator('.generated-full img').waitFor()
 await snap('open')
 await page.locator('dialog [data-save-art]').click()
 const [save]=await page.evaluate(()=>host.saved)
 assert.deepEqual(save,{cwd:'/parcel',task:'LAB-001',id:'a'.repeat(64)})
 assert.deepEqual(await page.evaluate(()=>host.read.map(r=>r.full)),[false,true])
 await page.keyboard.press('Escape')
 for(let n=0;n<2;n++){
  await click('more');await click('recover-art')
  await page.locator('dialog').waitFor({state:'hidden'})
 }
 assert.equal(await page.locator('.generated-preview').count(),2)
 assert.equal(await page.evaluate(()=>host.runs.length),0)
 assert.equal(await page.evaluate(()=>host.recover.length),2)
 await page.setViewportSize({width:360,height:720})
 await page.locator('.generated-preview').first().click()
 await page.locator('.generated-full img').waitFor()
 assert(await page.locator('dialog').evaluate(e=>e.scrollWidth<=e.clientWidth+1&&e.clientWidth<=innerWidth))
 await snap('narrow')
 await page.keyboard.press('Escape')
 // Simulate reopening a 0.5.5 reply which only included the Codex Markdown link.
 await page.evaluate(()=>{
  const db=JSON.parse(sessionStorage.saved)
  const m=db.projects[0].tasks[0].messages.at(-1)
  delete m.generated
  m.text='Вот котёнок на дереве. [Открыть изображение в полном размере](/fake/.codex/generated_images/threadA/ig_cat.png)'
  sessionStorage.saved=JSON.stringify(db)
 })
 await page.setViewportSize({width:1150,height:800})
 await page.reload()
 await page.locator('.generated-preview img').waitFor()
 assert.deepEqual(await page.evaluate(()=>host.links),[{cwd:'/parcel',task:'LAB-001',thread:'threadA',runIds:[m.runId]}])
 assert.doesNotMatch(await page.locator('.agent-body.prose').last().innerText(),/Открыть изображение в полном размере|generated_images/)
 await input.fill('покажи его')
 await page.locator('#auto-route').getByText('Открыть из истории').waitFor()
 const start=performance.now()
 await input.press('Enter')
 await page.locator('.generated-full img').waitFor()
 console.log('Local show, Enter to visible image in test browser (ms):',Math.round(performance.now()-start))
 assert.equal(await input.inputValue(),'')
 assert.deepEqual(await page.evaluate(()=>[host.runs.length,host.recover.length]),[0,0])
 await page.keyboard.press('Escape')
 await page.reload()
 await page.locator('.generated-preview img').waitFor()
 assert.equal(await page.evaluate(()=>host.links.length),0)
 await input.fill('Покажи его и добавь в проект')
 await input.press('Enter')
 await page.waitForFunction(()=>host.runs.length===1)
 assert.equal(await page.locator('.generated-full').count(),0)
 await page.evaluate(()=>host.finish())
 await page.locator('.status.done').waitFor()
 await page.evaluate(()=>{
  const db=JSON.parse(sessionStorage.saved)
  const m=db.projects[0].tasks[0].messages.at(-1)
  delete m.generated
  m.text='Нашёл файл.'
  sessionStorage.saved=JSON.stringify(db)
 })
 await page.reload()
 await input.fill('Покажи его')
 await input.press('Enter')
 await page.waitForFunction(()=>host.runs.length===1)
 assert.equal(await page.locator('.generated-full').count(),0)
 await page.evaluate(()=>host.finish())
 await page.locator('.status.done').waitFor()
 assert.deepEqual(errors,[])
 console.log('Generated image progress, preview, scoped PNG export, restart, recovery and narrow dialog passed')
}finally{await browser.close()}
