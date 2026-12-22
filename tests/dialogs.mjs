import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const desktop={width:1340,height:850}
const page=await browser.newPage({viewport:desktop,offline:true,locale:'ru-RU',reducedMotion:'reduce'})
page.setDefaultTimeout(4500)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',e=>{if(e.type()==='error')errors.push(e.text())})
await page.addInitScript(()=>{
 const models=['gpt-6.2-sol','gpt-6.3-astra']
 const time=Date.now()-400000
 const tasks=Array.from({length:20},(_,i)=>({
  id:'SHOP-'+String(120-i),title:i===0?'Возврат товара в каталог':i===1?'Фотографии и сроки доставки':'История заказа № '+(151-i),
  state:'done',access:'project',messages:[
   {role:'user',text:'Проверь, как обновляется остаток после возврата.',time:'15:42'},
   {role:'assistant',text:'В карточке товара и на витрине виден один и тот же остаток.',model:models[0],time:'15:46'}
  ],log:[],observations:[]
 }))
 const p={id:'shop',name:'Интернет-магазин',code:'SHOP',counter:120,cwd:'/workspace/catalog/'+('customer-orders-'.repeat(7)),
  sel:tasks[0].id,tasks,memo:[{title:'Остатки',text:'Срок бронирования заказа составляет 15 минут.',pinned:true}],pinned:[]}
 const run={task:tasks[0].id,runId:'stock',model:models[0],role:'work',state:'done',access:'project',started:time,ended:time+80000,count:1,files:1,errors:0}
 const graph={ready:true,version:'0.9.61',files:142,nodes:240,edges:870,hits:[]}
 const skill={id:'herness-ui-layout',status:'available',body:'description: Проверяет интерфейс на разных экранах.',path:'.agents/skills/herness-ui-layout/SKILL.md',sha256:'f'.repeat(64)}
 window.unexpected=[]
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return {projects:[p],pid:p.id,mode:'deep'}
   case 'save_state':return
   case 'inspect':return {auth:'chatgpt',models,limits:{usedPercent:36,windowDurationMins:10080}}
   case 'list_skills':return {installed:[],items:[skill]}
   case 'graph_refresh':return graph
   case 'memory_find':return {hits:[],count:0,total:0,next:null,graph,semantic:{state:'ready',indexed:120,total:120}}
   case 'estimate_tokens':return 340
   case 'agent_history':return d.run?{run,total:1,items:[{type:'files',operation:'read',text:'Чтение файла',state:'done',at:time,files:['src/inventory/stock.ts']}]}:{items:[run],total:1}
   default:window.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})
const modal=page.locator('#modal[open]')
const control=cmd=>page.locator('[data-do="'+cmd+'"]:visible').first()
const click=cmd=>control(cmd).click()
const snap=async id=>{if(process.env.SHOTS)await page.screenshot({path:resolve(process.env.SHOTS,'dialog-'+id+'.png')})}
const close=async()=>{await page.keyboard.press('Escape');await modal.waitFor({state:'hidden'})}
const size=(width,height)=>page.setViewportSize({width,height})
const active=()=>page.evaluate(()=>document.activeElement?.id||document.activeElement?.dataset.do)
async function checkLayout(id,width,height){
 await size(width,height)
 const report=await modal.evaluate(d=>{
  const r=d.getBoundingClientRect()
  const header=d.querySelector('header').getBoundingClientRect()
  const over=[d,...d.querySelectorAll('.content,button,header,.seg,#ctx-panel,#ctx-scroll,#agents-panel,#agent-list,#agent-detail,#agent-scroll,#memory-panel,.skill-scroll,.team-list,.ctx-head,.ctx-footer,.ctx-tools,.end,.mem-head,.mem-footer,label')].filter(e=>
   e.clientWidth&&e.scrollWidth-e.clientWidth>2&&!e.classList.contains('cut')).map(e=>[e.id||e.className,e.scrollWidth-e.clientWidth])
  const visible=e=>{
    const b=e.getBoundingClientRect()
    return b.top>=r.top-1&&b.bottom<=r.bottom+1&&b.width>0&&b.height>0
  }
  return {
   inset:r.left>=4&&r.top>=4&&r.right<=innerWidth-4&&r.bottom<=innerHeight-4,
   header:Math.abs(header.top-r.top)<1&&visible(d.querySelector('header .ib')),
   actions:[...d.querySelectorAll(':scope>.end button,.skill-actions button,.ctx-footer button')].every(visible),
   over
  }
 })
 assert.deepEqual(report,{inset:true,header:true,actions:true,over:[]},id+' '+width+'×'+height+' '+JSON.stringify(report))
}
async function inspect(id){
 for(const [w,h] of [[1440,900],[1024,640],[768,460],[640,340],[390,740],[320,568]]){
  await checkLayout(id,w,h)
  if([1440,320].includes(w))await snap(id+'-'+w)
 }
}
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 const input=page.locator('#input')
 await input.fill('Проверь карточки товаров в корзине и добавь тесты')
 await page.keyboard.press('Control+k')
 await modal.waitFor()
 assert.equal(await active(),'query')
 await inspect('search')
 await page.keyboard.type('119')
 assert.equal(await modal.locator('#results button:visible').count(),1)
 await page.keyboard.press('Enter')
 await modal.waitFor({state:'hidden'})
 assert.equal(await page.locator('.heading h1').innerText(),'Фотографии и сроки доставки')
 await page.setViewportSize(desktop)
 await click('task:SHOP-120')
 await click('more');await click('title')
 assert.equal(await active(),'name')
 await inspect('title')
 await close()
 await page.setViewportSize(desktop)
 await click('about')
 await page.keyboard.press('PageDown')
 await page.waitForFunction(()=>document.querySelector('#modal .content').scrollTop>0)
 await inspect('about')
 await page.mouse.move(160,330)
 await page.mouse.wheel(0,600)
 await page.waitForFunction(()=>document.querySelector('#modal .content').scrollTop>0)
 await checkLayout('scrolled',320,568)
 await page.mouse.click(2,2)
 await modal.waitFor({state:'hidden'})
 await page.setViewportSize(desktop)
 await click('computer')
 await page.keyboard.press('Shift+Tab')
 assert.equal(await active(),'computer-on')
 await page.keyboard.press('Tab')
 assert.equal(await active(),'close')
 const box=await modal.boundingBox()
 await page.mouse.move(box.x+64,box.y+88)
 await page.mouse.down()
 await page.mouse.move(2,2)
 await page.mouse.up()
 assert.ok(await modal.isVisible(),'Dragging out of a dialog must not close it')
 await inspect('computer')
 await page.setViewportSize(desktop)
 await close()
 assert.equal(await active(),'computer')
 for(const cmd of ['access','mode','inbox-open','inbox-settings','portable-open','note:1','memory','agents','skills','context']){
  await page.setViewportSize(desktop)
  await click(cmd)
  if(cmd==='context')await modal.locator('#ctx-scroll').waitFor()
  if(cmd==='agents')await modal.locator('.agent-path').waitFor()
  if(cmd==='memory')await modal.locator('.mem-list').waitFor()
  await inspect(cmd.split(':')[0])
  if(cmd==='agents'){
   await click('agents-tab:errors')
   assert.equal(await active(),'agents-tab:errors')
   await click('agents-tab:files')
   await inspect('files')
  }
  if(cmd==='skills'){
   await click('skill-catalog')
   await click('skill-preview:herness-ui-layout')
   await inspect('skill-detail')
  }
  if(cmd==='context'){
   await click('ctx-prompt')
   assert.equal(await active(),'ctx-prompt')
   await modal.locator('#ctx-raw').waitFor()
   await checkLayout('raw',320,568)
   await modal.locator('#ctx-raw').hover()
   await page.mouse.wheel(0,500)
   await page.waitForFunction(()=>document.querySelector('#modal .content').scrollTop>0)
   await checkLayout('scrolled-context',320,568)
  }
  await close()
 }
 await page.setViewportSize(desktop)
 await click('mode');await click('modeSet:team');await click('context')
 await modal.locator('#team-editor').waitFor()
 await inspect('team')
 await close()
 assert.deepEqual(await page.evaluate(()=>window.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Dialogs passed at 320–1440px, including focus, search, scroll, sticky actions, Escape and backdrop')
}finally{await browser.close()}
