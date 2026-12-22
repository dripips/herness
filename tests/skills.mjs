import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const payment='herness-payment-retry',regression='herness-regression',conflict='herness-debug'
const items=[conflict,regression,'herness-api-contract','herness-ui-layout','herness-code-review',
 'herness-db-migration',payment,'herness-accessibility'].map(id=>{
 const body=readFileSync(new URL('../src-tauri/src/skills/'+id+'/SKILL.md',import.meta.url),'utf8')
 const sha256=createHash('sha256').update(body).digest('hex')
 const status=id===conflict?'conflict':id===regression?'installed':'available'
 return {id,body,sha256,status,path:'.agents/skills/'+id+'/SKILL.md'}
})
const skill=items.find(s=>s.id===payment)
const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850},locale:'ru-RU',timezoneId:'Europe/Stockholm'})
const errors=[]
page.setDefaultTimeout(5000)
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})

await page.addInitScript(items=>{
 const host=window.host={allow:false,installs:[],writes:[],lists:[],runs:[],unexpected:[]}
 const task=(id,title,question,answer)=>({
  id,title,thread:'session-'+id,state:'done',access:'project',log:[],messages:[
   {role:'user',text:question,time:'21.12.26, 13:15'},
   {role:'assistant',text:answer,time:'21.12.26, 13:18',model:'gpt-6.2-sol'}
  ]
 })
 const current=task('BS-043','Повторная оплата заказа','Почему один заказ иногда оплачивается дважды?',
  'Нашёл гонку в обработчике оплаты. Два запроса успевают проверить статус заказа до первого ответа банка.\n\nНужно сохранить ключ попытки до отправки запроса и проверить одновременное нажатие в двух вкладках.')
 const reservation=task('BS-042','Срок действия брони','Как долго удерживаем товар?',
  'При переходе на страницу оплаты резервируем товар на 15 минут.')
 const checkout=task('BS-039','Возврат в корзину','Как восстановить заказ после возврата из банка?',
  'При возврате запрашиваем актуальный статус платежа.')
 const box={id:'box',name:'DEMO SHOP',cwd:'/workspace/DEMO SHOP',code:'BS',counter:43,
  sel:current.id,tasks:[current,reservation,checkout],pinned:['herness-regression'],memo:[
   {title:'Срок брони',text:'Для проверки срока бронирования используем reserveTTL.',pinned:true}
  ]}
 const fixture={pid:box.id,mode:'auto',projects:[box]}
 const graph={ready:true,version:'0.9.61',updated:Date.UTC(2026,11,21,15,45)/1000,
  files:384,nodes:2871,edges:6418,skipped:0,hits:[]}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  if(d?.cwd&&d.cwd!==box.cwd)throw Error('Incorrect project scope')
  switch(cmd){
   case 'load_state':return JSON.parse(sessionStorage.getItem('saved')||'null')||structuredClone(fixture)
   case 'save_state':sessionStorage.setItem('saved',JSON.stringify(d.data));return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36,windowDurationMins:10080},models:['gpt-6.2-sol','gpt-6.3-astra']}
   case 'list_skills':{
    const installed=items.filter(s=>s.status==='installed').map(s=>s.id)
    host.lists.push({cwd:d.cwd,installed})
    return structuredClone({installed,items})
   }
   case 'install_skill':{
    host.installs.push(structuredClone(d))
    const entry=items.find(s=>s.id===d.id)
    if(d.cwd!==box.cwd||entry?.status!=='available'||entry.sha256!==d.sha256)throw Error('Unexpected install request')
    if(!host.allow)return false
    entry.status='installed'
    host.writes.push(entry.path)
    return true
   }
   case 'graph_refresh':return graph
   case 'memory_find':return {hits:[],total:6,count:0,next:null,graph,semantic:{state:'ready',indexed:6,total:6}}
   case 'estimate_tokens':return Math.ceil(d.text.length/3)
   case 'launch':{
    const thread=d.req.thread||'thread-'+d.runId
    host.runs.push({id:d.id,...structuredClone(d.req)})
    d.events.onmessage({kind:'thread',thread})
    return {thread,tokens:120,observations:[],text:d.req.access==='read'?'Сверил результаты проверки.':'Добавил проверку повтора и тест одновременных запросов.'}
   }
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
},items)

const modal=page.locator('dialog[open]')
const control=cmd=>modal.locator('[data-do="'+cmd+'"]:visible').first()
const click=async cmd=>(await modal.isVisible()?modal:page).locator('[data-do="'+cmd+'"]:visible').first().click()
const snap=async file=>{if(process.env.SHOTS)await page.screenshot({animations:'disabled',path:resolve(process.env.SHOTS,file+'.png')})}
const query='Исправь повторное списание при оплате заказа и добавь тест'
const suggestion='skill-preview:'+payment
const expected={cwd:'/workspace/DEMO SHOP',id:payment,sha256:skill.sha256}
const panel=modal.locator('#ctx-panel')
const option=(kind,name)=>panel.locator('.ctx-item[data-kind="'+kind+'"]').filter({hasText:name}).locator('input[type=checkbox]')
const detail=modal.locator('#skill-detail')
async function completed(id){
 await page.waitForFunction(id=>{
  const task=JSON.parse(sessionStorage.getItem('saved')||'null')?.projects[0].tasks.find(t=>t.id===id)
  return task?.state==='done'&&window.host.runs.some(run=>run.id===id)
 },id)
 return page.evaluate(id=>window.host.runs.filter(run=>run.id===id),id)
}

try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await page.fill('#input',query)
 await page.locator('[data-do="'+suggestion+'"]:visible').first().waitFor()
 await snap('skill-suggest')
 await click(suggestion)
 await detail.waitFor()
 await control('skill-install').waitFor()
 await snap('skill-detail')
 await page.setViewportSize({width:760,height:590})
 await click('skill-text')
 const source=modal.locator('pre#skill-body')
 await source.waitFor()
 assert.equal((await source.textContent()).replaceAll('\r\n','\n'),skill.body.replaceAll('\r\n','\n'))
 assert.equal(await source.locator('*').count(),0)
 assert.ok(await modal.evaluate(d=>d.scrollWidth<=d.clientWidth+1&&d.scrollHeight<=d.clientHeight+1))
 assert.ok(await control('skill-install').evaluate(b=>b.getBoundingClientRect().bottom<=innerHeight))
 await snap('skill-compact')
 await page.setViewportSize({width:1340,height:850})
 assert.deepEqual(await page.evaluate(()=>window.host.installs),[])
 await click('skill-install')
 await page.waitForFunction(()=>window.host.installs.length===1)
 await click('close')
 const denied=await page.evaluate(()=>window.host)
 assert.deepEqual(denied.installs,[expected])
 assert.deepEqual(denied.runs,[])
 assert.deepEqual(denied.writes,[])
 assert.ok(denied.lists.every(call=>!call.installed.includes(payment)))
 assert.equal(await page.inputValue('#input'),query)

 // A new installation must preserve every previous choice in the open preview.
 await click('context')
 const note=option('note','Срок брони'),existing=option('skill',regression),added=option('skill',payment)
 await note.uncheck()
 await existing.uncheck()
 assert.equal(await added.count(),0)
 await click(suggestion)
 await detail.waitFor()
 await page.evaluate(()=>window.host.allow=true)
 await click('skill-install')
 await added.waitFor()
 assert.equal(await added.isChecked(),true)
 assert.equal(await note.isChecked(),false)
 assert.equal(await existing.isChecked(),false)
 assert.equal(await page.inputValue('#input'),query)
 const installed=await page.evaluate(()=>window.host)
 assert.deepEqual(installed.installs,[expected,expected])
 assert.deepEqual(installed.writes,[skill.path])
 assert.ok(installed.lists.at(-1).installed.includes(payment))
 assert.deepEqual(installed.runs,[])
 await click('ctx-prompt')
 const preview=await modal.locator('pre#ctx-raw').textContent()
 assert.ok(preview.includes(query))
 assert.ok(preview.includes('$'+payment))
 assert.doesNotMatch(preview,/herness-debug|herness-regression|reserveTTL/)
 await click('ctx-send')
 const first=await completed('BS-043')
 for(const run of first)assert.deepEqual(run.projectSkills,[payment])
 assert.equal(first[0].prompt,preview)
 assert.equal(first[0].memory,false)
 for(const run of first)assert.doesNotMatch(run.prompt,/herness-debug|herness-regression|reserveTTL/)

 // On a fresh task, ordinary Enter should use the now installed project skill.
 await click('new')
 await page.fill('#input',query)
 await page.press('#input','Enter')
 const next=await completed('BS-044')
 for(const run of next)assert.deepEqual(run.projectSkills,[regression,payment])
 assert.ok(next[0].prompt.includes('$'+payment))
 assert.ok(next[0].prompt.includes('$'+regression))
 assert.match(next[0].prompt,/reserveTTL/)
 for(const run of next)assert.doesNotMatch(run.prompt,/herness-debug/)

 // Hiding a suggestion leaves its draft intact. Restore it from the project catalog.
 const contract='skill-preview:herness-api-contract'
 const request='Проверь контракт API создания заказа'
 const banner=page.locator('[data-do="'+contract+'"]:visible').first()
 await click('new')
 await page.fill('#input',request)
 await banner.waitFor()
 await click(contract)
 await click('skill-hide')
 await modal.waitFor({state:'hidden'})
 assert.equal(await page.inputValue('#input'),request)
 await banner.waitFor({state:'hidden'})
 await click('skills')
 await click('skill-catalog')
 await modal.locator('#skill-catalog').waitFor()
 await click(contract)
 await click('skill-show')
 await control('skill-show').waitFor({state:'hidden'})
 if(await modal.isVisible())await click('close')
 assert.equal(await page.inputValue('#input'),request)
 await banner.waitFor()
 await click('skills')
 await click('skill-catalog')
 await modal.locator('#skill-catalog').waitFor()
 await snap('skills')
 await click('skill-preview:'+conflict)
 await detail.waitFor()
 assert.equal(await modal.locator('[data-do="skill-install"]').count(),0)
 await click('close')
 const final=await page.evaluate(()=>window.host)
 assert.equal(final.runs.length,first.length+next.length)
 assert.deepEqual(final.installs,[expected,expected])
 assert.deepEqual(final.writes,[skill.path])
 assert.ok(final.lists.every(call=>call.cwd===expected.cwd))
 assert.deepEqual(final.unexpected,[])
 assert.deepEqual(errors,[])
 console.log('Skill preview, consent, context selection, automatic reuse and conflict handling: passed')
}catch(e){
 console.error(errors,(await page.locator('body').innerText()).slice(-1100))
 throw e
}finally{await browser.close()}
