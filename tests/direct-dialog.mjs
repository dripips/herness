// Real browser, isolated fixture. A catalogue is not ordered, can grow,
// and may advertise levels above xhigh or just a single default.
import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1280,height:800},locale:'ru-RU'})
page.setDefaultTimeout(6000)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
page.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url())})
await page.addInitScript(()=>{
 const models=['gpt-6.3-astra','gpt-6.2-sol','gpt-6-luna','future','only','x'.repeat(240)]
 const levels=[['ultra','medium','low','high','xhigh','medium'],['high','medium','low'],['minimal','low','medium','high','xhigh','ultra'],[],['low'],['none','minimal','low','medium','high','xhigh','max','ultra','persistent']]
 const defaults=['ultra','medium','low','ultra','low','high']
 const modelInfo=models.map((id,i)=>({id,isDefault:i===0,defaultReasoningEffort:defaults[i],supportedReasoningEfforts:levels[i],inputModalities:['text','image']}))
 const p={id:'shop',code:'SHOP',cwd:'/workspace/qa',name:'Витрина',counter:0,tasks:[],memo:[],pinned:[],mode:'auto'}
 const state={pid:p.id,mode:'auto',projects:[p]}
 window.host={calls:[],state:null}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
   switch(cmd){
    case 'load_state':return JSON.parse(sessionStorage.getItem('saved')||'null')||structuredClone(state)
    case 'save_state':sessionStorage.setItem('saved',JSON.stringify(d.data));return
    case 'list_skills':return {installed:[],items:[]}
    case 'graph_refresh':return {ready:true,files:1,nodes:1,edges:0}
    case 'inspect':return {auth:'chatgpt',modelInfo,models,limits:{usedPercent:38,windowDurationMins:300}}
    default:host.calls.push(cmd);throw Error(cmd)
   }
 }}}
})
const dialog=page.locator('#modal')
const choose=level=>page.locator('[name=direct-depth][value="'+level+'"]').check()
const selected=()=>page.inputValue('[name=direct-depth]:checked')
async function open(){
 await page.locator('#workspace [data-do=mode]:visible').first().click()
 await dialog.locator('[data-do="modeSet:direct"]').click()
 await page.waitForSelector('#direct-depth')
}
async function snap(file){
 if(process.env.SHOTS)await dialog.screenshot({path:resolve(process.env.SHOTS,file+'.png'),animations:'disabled'})
}
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await open()
 assert.equal(await selected(),'ultra')
 assert.deepEqual(await page.locator('[name=direct-depth]').evaluateAll(items=>items.map(el=>el.value)),['low','medium','high','xhigh','ultra'])
 await snap('direct-ultra')
 await page.focus('#direct-model')
 await page.keyboard.press('Tab')
 assert.ok(await page.locator('[name=direct-depth]:checked').evaluate(e=>e===document.activeElement))
 await page.keyboard.press('ArrowLeft')
 assert.equal(await selected(),'xhigh')
 assert.match(await page.innerText('#direct-hint'),/отладки/)
 await page.selectOption('#direct-model','gpt-6.2-sol')
 assert.equal(await selected(),'medium')
 assert.equal(await page.locator('[value=ultra]').count(),0)
 await choose('high')
 await page.selectOption('#direct-model','gpt-6.3-astra')
 assert.equal(await selected(),'xhigh')
 await page.keyboard.press('Escape')
 assert.notEqual(await page.evaluate(()=>JSON.parse(sessionStorage.saved||'null')?.mode),'direct')
 await open()
 assert.equal(await selected(),'ultra')
 const models=await page.locator('#direct-model option').evaluateAll(items=>items.map(e=>e.value))
 let checks=0
 for(const [width,height] of [[320,568],[568,320],[390,844],[768,560],[1200,820],[1440,900]]){
  await page.setViewportSize({width,height})
  for(const id of models){
   await page.selectOption('#direct-model',id)
   assert.equal(await page.locator('[name=direct-depth]:checked').count(),1)
   if(id==='future')assert.equal(await selected(),'ultra')
   const layout=await dialog.evaluate(modal=>{
    const tracked=modal.querySelectorAll('#direct-depth label span,.content,.end,#direct-model,.manual-model')
    const footer=modal.querySelector('.end').getBoundingClientRect()
    return [...tracked].every(e=>e.scrollWidth<=e.clientWidth+1)&&footer.bottom<=innerHeight+1&&footer.top>=0&&modal.scrollHeight<=modal.clientHeight+1
   })
   assert.ok(layout,JSON.stringify({width,height,id}))
   if(width===320&&id===models[0])await snap('direct-compact')
   checks++
  }
 }
 await page.selectOption('#direct-model','gpt-6.3-astra')
 await choose('ultra')
 await dialog.locator('[data-do=direct-save]').click()
 await page.waitForFunction(()=>JSON.parse(sessionStorage.saved).projects[0].direct?.effort==='ultra')
 await page.reload()
 await open()
 assert.equal(await selected(),'ultra')
 assert.equal(await page.inputValue('#direct-model'),'gpt-6.3-astra')
 for(let i=0;i<50;i++){
  await page.selectOption('#direct-model',models[i%models.length])
  assert.equal(await page.locator('[name=direct-depth]:checked').count(),1)
 }
 assert.deepEqual(await page.evaluate(()=>host.calls),[])
 assert.deepEqual(errors,[])
 console.log('Direct mode passed ·',checks,'layouts, 50 model changes, keyboard, unsupported levels, cancel and restore')
}finally{await browser.close()}
