import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright-core'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:840},locale:'ru-RU'})
page.setDefaultTimeout(5000)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',e=>{if(e.type()==='error')errors.push(e.text())})
await page.route(/^https?:/,r=>{errors.push(r.request().url());return r.abort()})
await page.addInitScript(()=>{
 const task={id:'QA-001',title:'Проверка',access:'project',state:'done',messages:[],log:[]}
 const db={pid:'p',mode:'auto',projects:[{id:'p',name:'Демо',code:'QA',cwd:'/fixture/qa',memo:[],pinned:[],counter:1,sel:task.id,tasks:[task]}]}
 const h=window.host={reads:[],saved:[],changes:[],commands:[],unexpected:[]}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  if(cmd.startsWith('workbench_')&&cmd!=='workbench_stop'&&d.cwd!=='/fixture/qa')throw Error('wrong project')
  switch(cmd){
   case 'load_state':return db
   case 'editor_dirty':h.dirty=d.dirty;return
   case 'save_state':h.saved.push(d.data);return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36},models:['gpt-6.2-sol']}
   case 'graph_refresh':return {ready:true,hits:[]}
   case 'memory_find':return {hits:[],total:0,count:0,next:null,graph:{ready:true,hits:[]}}
   case 'list_skills':return []
   case 'workbench_files':{
    const a=d.action
    if(a.op==='index')return {paths:['README.md','src/main.js','src/lib/data.json'],truncated:false}
    if(a.op==='list')return {shell:'zsh',files:!a.path?
     [{name:'src',dir:true},{name:'public',dir:true},{name:'tests',dir:true},{name:'README.md'},{name:'binary.bin'},{name:'package.json'},{name:'vite.config.ts'}]:
     a.path==='src/lib'?[{name:'data.json'}]:[{name:'main.js'},{name:'delivery.ts'},{name:'catalog.css'},{name:'lib',dir:true},{name:'<img src=x>.md'}]}
    if(a.op==='read'){
     h.reads.push(a.path)
     if(a.path==='binary.bin')throw Error('Двоичный файл')
     return {version:'v1',writable:a.path!=='README.md',text:a.path.endsWith('delivery.ts')?'import { format, addDays } from "date-fns"\n\ninterface Order {\n  id: string\n  createdAt: Date\n  priority: boolean\n}\n\nexport function deliveryDate(order: Order) {\n  const days = order.priority ? 1 : 3\n  const next = addDays(order.createdAt, days)\n\n  // Выходные переносим на понедельник\n  while ([0, 6].includes(next.getDay())) {\n    next.setDate(next.getDate() + 1)\n  }\n\n  return format(next, "dd.MM.yyyy")\n}\n':'local_only <img src=x>\nтекст\n',eol:'LF'}
    }
    if(a.op==='save'){
     h.changes.push(a)
     if(h.conflict)throw Error('Файл изменился на диске')
     return {version:'v2'}
    }
    throw Error('unexpected '+a.op)
   }
   case 'workbench_run':{
    h.commands.push([d.command,d.path])
    d.events.onmessage('partial')
    if(d.command==='npm test')return {reason:'done',code:0,duration:384,output:'\x1b[32m✓\x1b[0m delivery.test.ts (12 тестов)\n\x1b[32m✓\x1b[0m catalog.test.ts (8 тестов)\n\nТесты   20 успешно · 2 файла\n'}
    if(d.command==='sleep 2')return new Promise(resolve=>{h.run=d.id;h.end=resolve})
    return {reason:'done',code:0,duration:50,output:'local_only <img src=x>\n'}
   }
   case 'workbench_stop':
    if(d.id===h.run)h.end({reason:'stopped',code:null,duration:112,output:'partial'})
    return
   default:h.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})
const loc=s=>page.locator(s)
const click=s=>loc(s).first().click()
const text=s=>loc(s).textContent()
const item=name=>page.locator('#wb-list button').filter({hasText:name}).click()
const shot=async label=>{if(process.env.WORKBENCH_SHOTS)await page.screenshot({path:'.tools/wb-'+label+'.png'})}
const code=loc('#wb-editor .cm-content')
const codeText=()=>code.locator('.cm-line').allTextContents().then(lines=>lines.join('\n'))
const edit=async value=>{
 await code.click()
 await code.press(process.platform==='darwin'?'Meta+a':'Control+a')
 await page.keyboard.insertText(value)
}
const noOverflow=async()=>assert.ok(await loc('#modal .content').evaluate(e=>e.scrollWidth<=e.clientWidth+1))
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await click('[data-do="workbench"]:visible')
 await loc('#wb-list button').first().waitFor()
 assert.deepEqual(await page.evaluate(()=>host.reads),[])
 assert.equal(await loc('#wb-shell-tab').getAttribute('title'),'Терминал (Ctrl+`)')
 await item('README')
 await loc('.desk-preview .desk-markdown').waitFor()
 await click('.desk-modes [data-mode=code]')
 await loc('#wb-editor .cm-content[contenteditable=false]').waitFor()
 assert.ok(!await code.isEditable())
 await item('binary')
 assert.match(await text('#wb-info'),/Двоичный/)
 await item('src')
 await loc('#wb-filter').fill('main')
 assert.equal(await loc('#wb-list button').count(),1)
 await item('main')
 assert.equal(await text('#wb-path'),'src/main.js')
 assert.ok(await code.isEditable())
 await loc('#wb-filter').fill('')
 assert.equal(await loc('#workbench img').count(),0)
 await click('#wb-find')
 const query=loc('.cm-search input[name=search]')
 await query.fill('текст')
 await query.press('Enter')
 await page.keyboard.press('Escape')
 assert.equal(await page.evaluate(()=>document.getSelection().toString()),'текст')
 await code.focus()
 await page.keyboard.press(process.platform==='darwin'?'Meta+p':'Control+p')
 await loc('.desk-palette input:focus').waitFor()
 await page.keyboard.press('Escape')
 await edit('local_only edited\n')
 await item('<img')
 assert.equal(await loc('.desk-tab.changed').count(),1)
 await loc('.desk-tab [data-tab]').filter({hasText:'main.js'}).click()
 assert.equal(await codeText(),'local_only edited\n')
 await loc('.desk-tab.active .desk-tab-x').click()
 await loc('#wb-prompt').waitFor()
 await click('#wb-keep')
 assert.equal(await codeText(),'local_only edited\n')
 await click('.desk-back')
 assert.ok(await page.evaluate(()=>host.dirty))
 await loc('#modal').waitFor({state:'hidden'})
 await click('[data-do="workbench"]:visible')
 assert.equal(await codeText(),'local_only edited\n')
 await code.click()
 await page.keyboard.press('Control+s')
 assert.deepEqual(await page.evaluate(()=>host.changes),[{op:'save',path:'src/main.js',version:'v1',text:'local_only edited\n'}])
 assert.ok(await loc('#wb-save').isDisabled())
 assert.equal(await page.evaluate(()=>host.dirty),false)
 await page.evaluate(()=>{host.conflict=true})
 await edit('another edit')
 await click('#wb-save')
 assert.match(await text('#wb-info'),/изменился/)
 assert.equal(await page.evaluate(()=>host.changes.at(-1).version),'v2')
 assert.equal(await codeText(),'another edit')
 await page.keyboard.press('Escape')
 await loc('#wb-prompt').waitFor()
 await click('#wb-keep')
 await click('#wb-info button')
 await click('#wb-command')
 const line=loc('#wb-command')
 await line.fill('echo local_only')
 await page.evaluate(()=>document.querySelector('#wb-run').click())
 assert.deepEqual(await page.evaluate(()=>host.commands),[])
 await line.press('Enter')
 assert.deepEqual(await page.evaluate(()=>host.commands),[['echo local_only','src']])
 assert.match(await text('#wb-exit'),/Код выхода 0/)
 assert.equal(await loc('#workbench img').count(),0)
 await shot('shell')
 await line.press('ArrowUp')
 assert.equal(await line.inputValue(),'echo local_only')
 await line.fill('sleep 2')
 await click('#wb-run')
 assert.match(await text('#wb-output'),/partial/)
 await click('.desk-back')
 await loc('[data-do="workbench:console"].desk-busy').waitFor()
 await click('[data-do="workbench"]:visible')
 assert.match(await text('#wb-output'),/partial/)
 await page.keyboard.press('Escape')
 assert.ok(await loc('#wb-stop').isVisible())
 await click('#wb-stop')
 assert.match(await text('#wb-exit'),/Остановлено/)
 await click('#wb-clear')
 assert.equal(await text('#wb-output'),'')
 await page.keyboard.press('Control+p')
 const quick=loc('.desk-palette input')
 await quick.fill('data.json')
 await loc('.desk-results button').first().waitFor()
 await quick.press('Enter')
 assert.equal(await text('#wb-path'),'src/lib/data.json')
 await loc('#wb-list [aria-selected=true][title="src/lib/data.json"]').waitFor()
 await item('delivery.ts')
 await line.fill('npm test')
 await line.press('Enter')
 await loc('#wb-output').getByText(/20 успешно/).waitFor()
 await shot('editor')
 await click('#wb-maximize')
 assert.ok(!await code.isVisible())
 await click('#wb-maximize')
 assert.ok(await code.isVisible())
 await click('#wb-hide-terminal')
 assert.ok(!await line.isVisible())
 await page.keyboard.press('Control+Backquote')
 assert.ok(await line.isVisible())
 for(const [selector,arrow] of [['.desk-vsplit','ArrowRight'],['.desk-hsplit','ArrowUp']]){
  const splitter=loc(selector)
  await page.waitForFunction(s=>Number(document.querySelector(s).getAttribute('aria-valuenow'))>0,selector)
  const attr=async name=>Number(await splitter.getAttribute('aria-value'+name))
  const before=await attr('now')
  const resized=async value=>page.waitForFunction(([s,v])=>Number(document.querySelector(s).getAttribute('aria-valuenow'))===v,[selector,value])
  await splitter.press(arrow)
  await resized(before+24)
  await splitter.press('End')
  await resized(await attr('max'))
  await splitter.press('Home')
  await resized(await attr('min'))
  await splitter.dblclick()
 }
 await page.keyboard.press('Control+b')
 assert.ok(!await loc('#wb-list').isVisible())
 await page.keyboard.press('Control+b')
 assert.ok(await loc('#wb-list').isVisible())
 await noOverflow()
 for(const width of [760,390,320]){
  await page.setViewportSize({width,height:700})
  if(width<720&&await loc('#wb-filter').isVisible())await click('#wb-sidebar')
  await noOverflow()
  await shot(width)
 }
 await page.setViewportSize({width:1340,height:840})
 await click('#modal header [data-do="close"]')
 await loc('#wb-prompt').waitFor()
 await click('#wb-drop')
 await loc('#modal').waitFor({state:'hidden'})
 await click('[data-do="workbench"]:visible')
 assert.ok(!await loc('#wb-editor').isVisible())
 assert.equal(await text('#wb-output'),'')
 await page.keyboard.press('Escape')
 assert.ok(!await page.evaluate(()=>JSON.stringify(host.saved).includes('local_only')))
 assert.deepEqual(await page.evaluate(()=>host.unexpected),[])
 await click('[data-do="workbench:console"]:visible')
 assert.ok(await line.isVisible())
 assert.equal(await loc('#modal .desk-max').count(),1)
 await click('#modal header [data-do="close"]')
 assert.deepEqual(errors,[])
 console.log('Файлы и консоль • навигация, поиск, сохранение, конфликт, закрытие, ручная команда, поток, остановка, приватность')
}finally{await browser.close()}
