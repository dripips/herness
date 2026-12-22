// Exercise real browser wheel events on the built desktop. The macOS
// WKWebView rubber-band effect itself needs a native trackpad check.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium,webkit} from 'playwright-core'

const engine=process.env.HERNESS_TEST_BROWSER||'chromium'
assert.ok(['chromium','webkit'].includes(engine),'HERNESS_TEST_BROWSER must be chromium or webkit')
const browser=engine==='webkit'
 ? await webkit.launch({headless:true,executablePath:process.env.HERNESS_WEBKIT_PATH||undefined})
 : await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1376,height:960},locale:'ru-RU'})
page.setDefaultTimeout(4500)
const errors=[]
page.on('pageerror',err=>errors.push(String(err)))
await page.route(/^https?:/,r=>{errors.push('Unexpected request');return r.abort()})
await page.addInitScript(()=>{
 const tasks=Array.from({length:44},(_,i)=>({
  id:'SHOP-'+String(i+1).padStart(3,'0'),state:'done',access:'project',title:'Проверка каталога '+(i+1),messages:[],log:[]
 }))
 const t=tasks[0]
 t.log=tasks.map(row=>({time:'11:15',text:row.title}))
 t.messages=tasks.flatMap(row=>[
  {role:'user',text:row.title,time:'11:15'},
  {role:'assistant',text:'Проверил названия и наличие товаров в каталоге.',model:'gpt-6.2-sol',time:'11:16'}
 ])
 t.messages.at(-1).text+='\n\n```\n'+'column_'.repeat(80)+'\n```'
 const project={id:'shop',cwd:'/mock/shop',code:'SHOP',name:'Каталог',tasks,sel:t.id,counter:tasks.length,memo:[],pinned:[]}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async cmd=>{
  switch(cmd){
   case 'load_state':return {projects:[project],pid:project.id,mode:'auto'}
   case 'save_state':return
   case 'inspect':return {auth:'chatgpt',models:['gpt-6.2-sol'],limits:{usedPercent:22}}
   case 'list_skills':return []
   case 'graph_refresh':return {ready:true,hits:[]}
   default:throw Error('Unexpected '+cmd)
  }
 }}}
 window.wheels=0
 window.rootMoved=false
 addEventListener('wheel',()=>window.wheels++,{passive:true,capture:true})
 // Also catch a displacement that has already snapped back by the next assertion.
 addEventListener('scroll',event=>{
  if([document,document.body,document.documentElement,document.querySelector('#workspace')].includes(event.target))window.rootMoved=true
 },true)
})

async function fixedViewport(){
 const state=await page.evaluate(()=>{
  const style=getComputedStyle(document.scrollingElement)
  const issues=[]
  for(const name of ['html','body','#workspace']){
   const node=document.querySelector(name),box=node.getBoundingClientRect()
   if(node.scrollTop||node.scrollLeft||box.left||box.top)issues.push(name+' displaced')
   if(node.scrollWidth>innerWidth||node.scrollHeight>innerHeight||
      box.right>innerWidth||box.bottom>innerHeight)issues.push(name+' overflows')
  }
  return {issues,moved:window.rootMoved,overscroll:[style.overscrollBehaviorX,style.overscrollBehaviorY],
   overflow:[style.overflowX,style.overflowY]}
 })
 assert.deepEqual(state.issues,[])
 assert.equal(state.moved,false,'The document or workspace scrolled')
 assert.deepEqual(state.overscroll,['none','none'])
 for(const axis of state.overflow)assert.ok(['hidden','clip'].includes(axis),'Page overflow: '+axis)
}

async function wheel(dx,dy){
 const before=await page.evaluate(()=>window.wheels)
 await page.mouse.wheel(dx,dy)
 await page.waitForFunction(count=>window.wheels>count,before)
 // Wheel dispatch is asynchronous with respect to the compositor.
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
 await fixedViewport()
}

async function scrollInside(selector,horizontal=false){
 const panel=page.locator(selector)
 const axis=horizontal?'scrollLeft':'scrollTop'
 const move=delta=>wheel(horizontal?delta:0,horizontal?0:delta)
 const position=()=>panel.evaluate((e,key)=>e[key],axis)
 await panel.hover()
 const end=await panel.evaluate((e,key)=>{
  e[key]=0
  return key==='scrollTop'?e.scrollHeight-e.clientHeight:e.scrollWidth-e.clientWidth
 },axis)
 assert.ok(end>0,selector+' must have scrollable content')
 await move(-460)
 assert.equal(await position(),0,selector+' moved past the start')
 await move(125)
 await page.waitForFunction(([selector,key])=>document.querySelector(selector)[key]>0,[selector,axis])
 await panel.evaluate((e,[key,end])=>{e[key]=end},[axis,end])
 await move(460)
 assert.equal(await position(),end,selector+' moved past the end')
 await move(-125)
 await page.waitForFunction(([selector,key,end])=>document.querySelector(selector)[key]<end,[selector,axis,end])
}

try{
 await page.goto(pathToFileURL(resolve(process.env.HERNESS_TEST_DIST||'dist','index.html')).href)
 await page.locator('.status.done').waitFor()
 await page.evaluate(()=>document.fonts.ready)
 await fixedViewport()
 await page.locator('header.top').hover()
 for(const [dx,dy] of [[-640,0],[640,0],[0,-480],[0,480]])await wheel(dx,dy)
 await scrollInside('.conversation')
 await scrollInside('#thread-history pre',true)
 const chatOffset=()=>page.locator('.conversation').evaluate(e=>e.scrollTop)
 const before=await chatOffset()
 await scrollInside('.left .tree')
 await page.locator('[data-do="log"]').click()
 await scrollInside('#modal > .content')
 await page.keyboard.press('Escape')
 await page.locator('#modal').waitFor({state:'hidden'})
 assert.equal(await chatOffset(),before,'Scrolling a sibling or dialog moved the conversation')
 await page.setViewportSize({width:1280,height:580})
 await scrollInside('.right')
 await page.setViewportSize({width:834,height:610})
 await scrollInside('.conversation')
 await page.locator('[data-do="board"]').click()
 await scrollInside('.board')
 assert.deepEqual(errors,[])
 console.log(engine+' · Fixed desktop viewport, wheel boundaries, conversation, code, sidebars, dialog and board passed.')
}finally{await browser.close()}
