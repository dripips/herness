// Load the exact offline bundle and CSS with the desktop CSP in an isolated
// browser. All routes, including the mock origin, are fulfilled in memory.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {chromium} from 'playwright-core'

const csp=JSON.parse(readFileSync('src-tauri/tauri.conf.json')).app.security.csp
const origin='https://editor.test'
const html=`<!doctype html><meta charset="utf-8">
 <link rel="stylesheet" href="/app.css"><style>
 #modal[open]{margin:0;width:100vw;max-width:none;height:100dvh;max-height:none;display:flex;flex-direction:column;border:none}
 .controls{display:flex;align-items:center;gap:12px;padding:8px}
 </style>
 <dialog id="modal"><div class="controls"><button id="swap">Вкладка</button>
 <button id="toggle">Чтение</button><button id="wrap">Перенос</button>
 <span id="pos"></span></div><div id="code"></div></dialog>
 <script src="/code-editor.js"></script><script src="/fixture.js"></script>`
const fixture=`
 const q=s=>document.querySelector(s)
 const file={
  path:new URLSearchParams(location.search).get('file')||'app.ts',readOnly:false,
  text:'export const orders = [1, 2]\\r\\n// <img src=x> orders\\r\\n'+
   Array.from({length:360},(_,i)=>'const item'+i+' = { name: "Главная", amount: 125, isTest: true }').join('\\r\\n')}
 let saved='',txt='',prev=null,locked=false,wrap=false
 q('#modal').showModal()
 const editor=HernessCode.createEditor(q('#code'),{
  onPosition:(line,col)=>q('#pos').textContent=line+'/'+col,
  onSave(){saved=editor.value()},onChange(s){txt=s}
 })
 q('#toggle').onclick=()=>editor.setReadOnly(locked=!locked)
 q('#wrap').onclick=()=>editor.wrap(wrap=!wrap)
 q('#swap').onclick=()=>{
  const held=editor.capture()
  if(prev)editor.restore(prev)
  else editor.open({path:'Cargo.toml',text:'[group]\\nid = 14',readOnly:false})
  prev=held
  editor.focus()
 }
 editor.open(file)
 editor.focus()
`
const assets=new Map([
 ['/',{contentType:'text/html',body:html,headers:{'Content-Security-Policy':csp}}],
 ['/fixture.js',{contentType:'text/javascript',body:fixture}],
 ['/code-editor.js',{contentType:'text/javascript',body:readFileSync('dist/code-editor.js')}],
 ['/app.css',{contentType:'text/css',body:readFileSync('dist/app.css')}]
])
const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:990,height:540},locale:'ru-RU'})
page.setDefaultTimeout(5000)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',e=>{if(e.type()==='error')errors.push(e.text())})
await page.route('**/*',r=>{
 const url=new URL(r.request().url()),asset=assets.get(url.pathname)
 if(url.origin===origin&&asset)return r.fulfill(asset)
 errors.push(url.href)
 return r.abort()
})
const l=s=>page.locator(s),field=l('.cm-content'),find=l('input[name=search]'),line=l('input[name=line]')
const assertNoOverflow=async()=>assert.ok(await page.evaluate(()=>[document.body,...document.querySelectorAll('.cm-panel,.ce-row,.cm-goto-line')].every(e=>e.scrollWidth<=e.clientWidth+1)))
const text=()=>page.evaluate(()=>editor.value())
const pos=()=>l('#pos').innerText()
try{
 await page.goto(origin)
 await field.waitFor()
 assert.equal(await pos(),'1/1')
 const original=await text()
 assert.ok(original.includes('\n')&&!original.includes('\r'))
 assert.equal(await l('.cm-content img').count(),0)
 await page.keyboard.press('Tab')
 assert.ok((await text()).startsWith('  export'))
 await page.keyboard.press('Shift+Tab')
 assert.equal(await text(),original)
 await page.keyboard.press('End')
 await page.keyboard.insertText(' // imported')
 await page.keyboard.press('ControlOrMeta+s')
 const changed=await text()
 assert.ok(changed.includes('// imported'))
 assert.ok(await page.evaluate(()=>saved===txt&&saved===editor.value()))
 await page.keyboard.press('ControlOrMeta+z')
 assert.equal(await text(),original)
 await page.keyboard.press('ControlOrMeta+Shift+z')
 assert.equal(await text(),changed)
 await page.keyboard.press('ControlOrMeta+f')
 await find.fill('orders')
 await find.press('Enter')
 assert.equal(await l('.ce-count').innerText(),'2')
 await l('input[name=replace]').fill('goods')
 await l('button[name=replaceAll]').click()
 assert.equal(await text(),changed.replaceAll('orders','goods'))
 await page.keyboard.press('Escape')
 assert.ok(!await find.isVisible())
 assert.ok(await l('#modal[open] .cm-content:focus').isVisible())
 await page.keyboard.press('ControlOrMeta+z')
 assert.equal(await text(),changed)
 await page.keyboard.press('ControlOrMeta+g')
 await line.fill('182:3')
 await line.press('Enter')
 assert.equal(await pos(),'182/3')
 const scrolled=()=>page.waitForFunction(()=>document.querySelector('.cm-scroller').scrollTop>500)
 await scrolled()
 const scroll=()=>l('.cm-scroller').evaluate(e=>e.scrollTop)
 const y=await scroll()
 await l('#swap').click()
 assert.equal(await text(),'[group]\nid = 14')
 await l('#swap').click()
 assert.equal(await pos(),'182/3')
 await scrolled()
 assert.ok(Math.abs(y-await scroll())<5)
 await page.keyboard.press('ControlOrMeta+z')
 assert.equal(await text(),original)
 await l('#toggle').click()
 assert.equal(await field.getAttribute('contenteditable'),'false')
 assert.equal(await field.getAttribute('aria-readonly'),'true')
 await field.focus()
 await page.keyboard.press('ControlOrMeta+f')
 await find.fill('item')
 assert.ok(!await l('input[name=replace]').isVisible())
 await find.press('Escape')
 assert.equal(await text(),original)
 await l('#toggle').click()
 await l('#wrap').click()
 for(const width of [320,390,770]){
  await page.setViewportSize({width,height:430})
  await field.focus()
  await page.keyboard.press('ControlOrMeta+f')
  await find.fill('item')
  await assertNoOverflow()
  await find.press('Escape')
  await field.focus()
  await page.keyboard.press('ControlOrMeta+g')
  await line.waitFor()
  await assertNoOverflow()
  await l('#swap').click()
  await l('#swap').click()
  assert.ok(!await line.isVisible())
 }
 for(const ext of ['go','rs','ini','jsx','json','md','html','sql','py','ps1','txt','zsh','h','dart','xml',
  'ts','css','vue','yml','properties','rb','diff','sh','swift','dockerfile','nginx.conf','__proto__']){
  await page.goto(origin+'/?file='+ext)
  await field.waitFor()
  assert.equal(await text(),original)
 }
 assert.deepEqual(errors,[])
 console.log('CodeMirror • CSP, отступы, поиск и замена, переход, вкладки, отмена, переносы, чтение и языки')
}finally{await browser.close()}

