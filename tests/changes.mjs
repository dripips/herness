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
 const h=window.host={reads:[],saved:[],unexpected:[],repos:['.','web/client','api']}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return db
   case 'save_state':h.saved.push(d.data);return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36},models:['gpt-6.2-sol']}
   case 'graph_refresh':return {ready:true,hits:[]}
   case 'memory_find':return {hits:[],total:0,count:0,next:null,graph:{ready:true,hits:[]}}
   case 'list_skills':return []
   case 'change_repos':return {repos:h.repos,truncated:false}
   case 'change_list':{
    if(d.cwd!=='/fixture/qa')throw Error('wrong project')
    if(d.repo==='.')return {branch:'main',commit:'a'.repeat(40),base:'origin/main',files:[]}
    if(d.repo==='api')return {branch:'',commit:'b'.repeat(40),base:'',files:[]}
    return {branch:'feature/next',commit:'f'.repeat(40),base:'origin/trunk',files:d.branch?
     [{path:'branch.txt',scope:'branch',status:'A'}]:
     [{path:'src/ui & main.js',scope:'staged',status:'M'},
      {path:'src/ui & main.js',scope:'unstaged',status:'M'},
      {path:'removed.js',scope:'unstaged',status:'D'},
      {path:'<img src=x>.md',scope:'untracked',status:'?'},
      {path:'binary.bin',scope:'untracked',status:'?'}]}
   }
   case 'change_file':{
    h.reads.push(d)
    if(d.path==='binary.bin')throw Error('Двоичный файл')
    if(h.delay)return new Promise(resolve=>{h.resolve=resolve})
    const content=d.scope+' <img src=x>\nlocalOnly'
    return {content,diff:'@@ -4,1 +4,2 @@\n-old\n+'+d.scope+' <script>bad()</script>\n+localOnly'}
   }
   default:h.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})
const loc=s=>page.locator(s)
const click=s=>loc(s).first().click()
const file=i=>click('[data-change-file="'+i+'"]')
const select=i=>loc('#change-repo').selectOption(String(i))
const text=s=>loc(s).textContent()
const noOverflow=async()=>assert.ok(await loc('#modal .content').evaluate(e=>e.scrollWidth<=e.clientWidth+1))
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await loc('#input').waitFor()
 const open='[data-do="changes"]:visible'
 if(!await loc(open).count())await click('[data-do="more"]:visible')
 await click(open)
 await loc('#change-search').waitFor()
 assert.equal(await loc('#change-repo option').count(),3)
 assert.match(await text('#change-preview'),/Локальных изменений нет/)
 await select(1)
 await loc('[data-change-file="4"]').waitFor()
 assert.match(await text('#change-ref'),/feature\/next/)
 assert.equal(await page.evaluate(()=>host.reads.length),0)
 assert.equal(await loc('#changes img,#changes script').count(),0)
 await file(0)
 assert.match(await text('.change-added:first-of-type, .change-added:nth-child(3)'),/staged <script>/)
 assert.match(await text('.change-removed'),/old/)
 await click('[data-change-view=file]')
 assert.match(await text('.change-scroll'),/staged <img src=x>/)
 assert.equal(await loc('#changes img,#changes script').count(),0)
 await file(1)
 assert.match(await text('.change-scroll'),/unstaged/)
 await file(2)
 assert.equal(await text('[data-change-view=file]'),'До удаления')
 await loc('#change-search').fill('img')
 assert.equal(await loc('[data-change-file]').count(),1)
 await file(3)
 assert.match(await text('.change-scroll'),/untracked/)
 await loc('#change-search').fill('')
 await file(4)
 assert.match(await text('#change-preview'),/Двоичный файл/)
 await click('[data-change-mode=branch]')
 await file(0)
 assert.match(await text('.change-scroll'),/branch/)
 assert.deepEqual(await page.evaluate(()=>host.reads.at(-1)),{repo:'web/client',cwd:'/fixture/qa',path:'branch.txt',scope:'branch'})
 await noOverflow()
 await page.setViewportSize({width:390,height:760})
 await noOverflow()
 await page.evaluate(()=>{host.delay=true})
 await file(0)
 await page.waitForFunction(()=>!!host.resolve)
 await select(2)
 await page.evaluate(()=>host.resolve({diff:'Stale',content:'Stale'}))
 assert.equal(await loc('[data-change-mode=branch]').isDisabled(),true)
 assert.doesNotMatch(await text('#change-preview'),/Stale/)
 assert.equal(await loc('[data-do="close"]:visible').count(),1)
 await page.evaluate(()=>{host.repos=[]})
 await click('[data-change-refresh]')
 assert.match(await text('#changes'),/Не найдено/)
 await page.keyboard.press('Escape')
 assert.ok(!await page.evaluate(()=>JSON.stringify(host.saved).includes('localOnly')))
 assert.deepEqual(await page.evaluate(()=>host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Изменения • вложенные репозитории, индекс и рабочая копия, коммиты, удаление, фильтр, приватность и смена проекта')
}finally{await browser.close()}
