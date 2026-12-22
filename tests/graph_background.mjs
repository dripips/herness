import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850},locale:'ru-RU'})
const errors=[]
page.setDefaultTimeout(3000)
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
await page.clock.install({time:new Date('2026-12-01T10:00:00Z')})
await page.clock.pauseAt(new Date('2026-12-01T10:01:00Z'))

await page.addInitScript(()=>{
 const host=window.host={maps:[],runs:[],finds:[],unexpected:[]}
 const past={id:'A-001',title:'Прошлая задача',access:'project',state:'done',log:[],
  messages:[{role:'assistant',text:'Заметка о lastCheckpoint',time:'10:00'}]}
 const project={id:'a',code:'A',name:'Alpha',cwd:'/mock/alpha',counter:2,sel:null,memo:[],pinned:[],
  tasks:[past,{...past,id:'A-002',title:'Закрытая задача',private:true,messages:[]}]}
 const disabled={...project,id:'b',code:'B',name:'Beta',cwd:'/mock/beta',tasks:[],counter:0,graph:false}
 const graph={ready:true,version:'test',updated:1700000000,nodes:1,files:1,edges:0,
  hits:[{label:'cachedSymbol',file:'src/cache.js',line:9,links:[]}]}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return structuredClone({projects:[project,disabled],pid:'a',mode:'auto'})
   case 'save_state':return
   case 'inspect':return {auth:'chatgpt',models:['gpt-6.2-sol']}
   case 'list_skills':return []
   case 'estimate_tokens':return Math.ceil(d.text.length/3)
   case 'graph_refresh':
    host.maps.push(d.cwd)
    return new Promise((resolve,reject)=>{host.finish=ok=>ok?resolve(graph):reject('Не удалось обновить')})
   case 'memory_find':{
    host.finds.push(d.cwd)
    if(host.slow)await new Promise(resolve=>{host.release=resolve})
    const hits=d.cwd===project.cwd?[{task:past.id,kind:'assistant',index:0,time:'10:00',excerpt:past.messages[0].text}]:[]
    return {hits,total:hits.length,count:hits.length,graph:host.cached?graph:{ready:false,hits:[]}}
   }
   case 'launch':{
    host.runs.push(d.req)
    if(host.pause)await new Promise(resolve=>{host.resume=resolve})
    if(host.edit==='files')d.events.onmessage({kind:'observation',activity:'files',files:['src/cache.js'],text:'Изменён файл'})
    if(host.edit==='write')d.events.onmessage({kind:'activity',id:'1',type:'command',state:'done',operation:'write',text:'Запись файла'})
    host.edit=null
    return {thread:'test-'+d.id,text:'Готово.',tokens:20}
   }
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})

const modal=page.locator('dialog[open]')
const click=async cmd=>(await modal.isVisible()?modal:page).locator('[data-do="'+cmd+'"]:visible').first().click()
const maps=()=>page.evaluate(()=>window.host.maps)
const send=async (edit=null)=>{
 const before=await page.evaluate(edit=>{window.host.edit=edit;return window.host.runs.length},edit)
 await page.fill('#input','Проверь задачу '+before)
 await page.press('#input','Enter')
 await page.locator('.status.done').waitFor()
 const runs=await page.evaluate(()=>window.host.runs)
 assert.equal(runs.length,before+1)
 return runs.at(-1)
}

try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 // With time frozen, the host never finishes the initial scan or any dispatch timer.
 const cold=await send()
 assert.match(cold.prompt,/lastCheckpoint/)
 assert.doesNotMatch(cold.prompt,/cachedSymbol/)
 assert.deepEqual(await maps(),['/mock/alpha'])
 await page.evaluate(()=>window.host.cached=true)
 const warm=await send()
 assert.match(warm.prompt,/cachedSymbol/)
 assert.match(warm.prompt,/Снимок Graphify может быть устаревшим/)
 await click('mem-graph')
 await modal.locator('.graph-summary').waitFor()
 assert.match(await modal.innerText(),/последняя сохранённая карта/)
 assert.equal(await modal.locator('[data-do="mem-refresh"]').isDisabled(),true)
 await click('close')

 // A manual preview can wait for search, independently of the running scan.
 await page.evaluate(()=>window.host.slow=true)
 await page.fill('#input','Проверь контекст')
 await click('context')
 await page.clock.fastForward(1000)
 await modal.locator('.ctx-loading').waitFor()
 await page.evaluate(()=>window.host.release())
 await modal.locator('[data-kind="file"]').waitFor()
 await click('ctx-back')
 // Automatic dispatch has a deadline, and a late memory result cannot resubmit.
 await page.press('#input','Enter')
 assert.doesNotMatch(await page.locator('#job-label').innerText(),/Graphify/)
 await page.clock.fastForward(500)
 await page.locator('.status.done').waitFor()
 await page.evaluate(()=>{window.host.release();window.host.slow=false;window.host.finish(false)})
 const runs=await page.evaluate(()=>window.host.runs)
 assert.equal(runs.length,3)
 assert.equal(runs[2].memory,true)
 assert.doesNotMatch(runs[2].prompt,/lastCheckpoint|cachedSymbol/)
 assert.match((await send()).prompt,/cachedSymbol/)
 await page.clock.fastForward(12000)
 assert.deepEqual(await maps(),['/mock/alpha'])
 assert.equal(await page.locator('#graph-status').innerText(),'Проверить')

 // Manual retry, then edits during a scan, produce just one trailing refresh.
 await click('mem-graph')
 await click('mem-refresh')
 await click('close')
 await send('files')
 await page.clock.fastForward(4500)
 assert.equal((await maps()).length,2)
 await page.evaluate(()=>window.host.finish(true))
 await page.clock.fastForward(4100)
 assert.equal((await maps()).length,3)
 await page.evaluate(()=>window.host.finish(true))
 await send('files')
 await page.clock.fastForward(2500)
 await send('write')
 await page.clock.fastForward(2500)
 assert.equal((await maps()).length,3)
 await page.clock.fastForward(1600)
 assert.equal((await maps()).length,4)
 await page.evaluate(()=>window.host.finish(true))
 await send()
 await page.clock.fastForward(9000)
 assert.equal((await maps()).length,4)

 // A new task during the debounce window postpones the scan. Manual refresh
 // after that task consumes the queued update instead of starting two scans.
 await send('files')
 await page.evaluate(()=>window.host.pause=true)
 await page.fill('#input','Проверь ещё раз')
 await page.press('#input','Enter')
 await page.clock.fastForward(4200)
 assert.equal((await maps()).length,4)
 await page.evaluate(()=>{window.host.pause=false;window.host.resume()})
 await page.locator('.status.done').waitFor()
 await click('mem-graph')
 await click('mem-refresh')
 await click('close')
 await page.evaluate(()=>window.host.finish(true))
 await page.clock.fastForward(9000)
 assert.equal((await maps()).length,5)

 const searches=await page.evaluate(()=>window.host.finds.length)
 await click('task:A-002')
 const hidden=await send()
 assert.equal(hidden.memory,false)
 assert.doesNotMatch(hidden.prompt,/lastCheckpoint|cachedSymbol|herness_memory/)
 assert.equal(await page.evaluate(()=>window.host.finds.length),searches)
 await click('project:b')
 assert.doesNotMatch((await send('files')).prompt,/cachedSymbol|lastCheckpoint/)
 await page.clock.fastForward(9000)
 assert.deepEqual(await maps(),Array(5).fill('/mock/alpha'))
 assert.deepEqual(await page.evaluate(()=>window.host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Background Graphify, cached context, bounded recall, coalesced edits and privacy: passed')
}catch(e){
 console.error(errors,(await page.locator('body').innerText()).slice(-900))
 throw e
}finally{await browser.close()}
