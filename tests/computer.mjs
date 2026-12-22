import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850},locale:'ru-RU'})
page.setDefaultTimeout(4500)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
await page.addInitScript(()=>{
 const host=window.host={runs:[],stops:[],finish:()=>host.runs.at(-1).resolve({thread:'ephemeral',tokens:321,text:'Проверено.'})}
 const fixture=id=>({id,cwd:'/tmp/'+id,name:id==='one'?'Витрина':'Доставка',code:id==='one'?'WEB':'SHIP',counter:0,tasks:[],memo:[],pinned:[]})
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return {mode:'auto',pid:'one',projects:[fixture('one'),fixture('two')]}
   case 'save_state':host.saved=d.data;return
   case 'estimate_tokens':return 540
   case 'inspect':return {auth:'chatgpt',models:['text','visual'],modelInfo:[{id:'text',inputModalities:['text']},{id:'visual',inputModalities:['text','image']}]}
   case 'list_skills':return []
   case 'launch':return new Promise((resolve,reject)=>host.runs.push({...d,resolve,reject}))
   case 'stop':{
    const r=host.runs.at(-1)
    if(d.runId!==r.runId||d.id!==r.id||d.cwd!==r.req.cwd)throw Error('Incorrect task or run')
    host.stops.push(d.runId);r.reject(Error('Прервано'));return
   }
   default:throw Error(cmd)
  }
 }}}
})
const el=s=>page.locator(s)
const click=cmd=>el('[data-do="'+cmd+'"]:visible').first().click()
const run=n=>page.waitForFunction(n=>host.runs.length===n,n)
const req=()=>page.evaluate(()=>host.runs.at(-1).req)
const input=el('#input')
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await input.fill('Открой сайт в браузере и проверь, как работает поиск по каталогу')
 await click('computer')
 await el('[data-do="computer-on"]').waitFor()
 if(process.env.SHOTS)await page.screenshot({path:resolve(process.env.SHOTS,'computer.png')})
 await click('computer-on')
 await click('computer-off')
 assert.equal(await el('.computer-note').count(),0)
 await click('computer');await click('computer-on')
 await click('send');await click('ctx-reset');await click('ctx-prompt')
 assert.match(await el('#ctx-raw').innerText(),/herness_computer/)
 await click('ctx-send');await run(1)
 const first=await req()
 assert.equal(first.computer,true);assert.equal(first.model,'visual')
 assert.equal(first.thread,null);assert.equal(first.images,undefined)
 await page.evaluate(()=>{host.runs[0].events.onmessage({kind:'thread',thread:'ephemeral'});host.finish()})
 await el('.computer-toggle').waitFor()
 assert.equal(await page.evaluate(()=>JSON.stringify(host.saved).includes('ephemeral')),false)
 assert.equal(await page.evaluate(()=>host.saved.projects[0].tasks[0].closedTokens),321)
 await input.fill('Исправь подпись');await click('send');await run(2)
 assert.equal((await req()).computer,undefined)
 assert.doesNotMatch((await req()).prompt,/herness_computer/)
 await page.keyboard.press('Control+Period');await el('.computer-toggle').waitFor()
 await click('computer');await click('computer-on');await click('project:two')
 assert.equal(await el('.computer-note').count(),0)
 await click('project:one');await input.fill('Проверь поиск со второй страницы')
 await click('computer');await click('computer-on');await click('send')
 assert.equal(await el('#ctx-fresh').count(),0)
 await click('ctx-send');await run(3)
 await click('project:two')
 await click('computer-stop')
 await page.waitForFunction(()=>host.stops.length===2)
 await page.waitForFunction(()=>!document.querySelector('.computer-stop'))
 await click('access');await click('permit:read');await click('computer')
 assert.equal(await el('[data-do="computer-on"]').count(),0)
 assert.match(await el('#modal').innerText(),/Рабочая папка/)
 assert.deepEqual(errors,[])
 console.log('Local computer consent, preview, scope, routing, ephemeral session, stop and read-only exclusion passed')
}finally{await browser.close()}
