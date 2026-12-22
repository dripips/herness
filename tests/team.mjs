import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850},locale:'ru-RU',timezoneId:'Europe/Stockholm'})
const errors=[]
page.setDefaultTimeout(5000)
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})

await page.addInitScript(()=>{
 const host=window.host={runs:[],grants:[],blockAfter:null,unexpected:[]}
 const task=(id,title,question,answer)=>({id,title,state:'done',access:'project',log:[],messages:[
  {role:'user',text:question,time:'21.12.26, 13:15'},
  {role:'assistant',text:answer,time:'21.12.26, 13:18',model:'gpt-6.2-sol'}
 ]})
 const current=task('BS-043','Статус заказа после оплаты','Как покупателю узнать, поступила ли оплата?',
  'Сейчас покупатель видит только результат перехода на сайт банка. Для подтверждения оплаты нужен статус заказа из нашего сервиса.')
 const other=task('BS-042','Срок действия брони','Как долго удерживаем товар?',
  'При переходе на страницу оплаты резервируем товар на 15 минут.')
 const box={id:'box',name:'DEMO SHOP',cwd:'/workspace/DEMO SHOP',code:'BS',counter:43,
  sel:current.id,tasks:[current,other],pinned:[],memo:[
   {title:'Данные для оплаты',text:'Для проверки использовать только локальный имитатор банка.',pinned:true}
  ]}
 const fixture={pid:box.id,mode:'auto',projects:[box]}
 const graph={ready:true,version:'0.9.61',updated:Date.UTC(2026,11,21,15,45)/1000,
  files:384,nodes:2871,edges:6418,skipped:0,hits:[]}
 const replies=[
  'Добавил поле paymentState в ответ GET /orders/{id}/status. Значение pending означает, что подтверждение банка ещё не пришло.',
  'Карточка PaymentStatus показывает ожидание и повторяет запрос после возвращения из банка.',
  'Проверены три состояния оплаты. Тесты проходят. Проверка с настоящим банком не выполнялась.'
 ]
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  if(d?.cwd&&d.cwd!==box.cwd)throw Error('Incorrect project scope')
  switch(cmd){
   case 'load_state':return JSON.parse(sessionStorage.getItem('saved')||'null')||structuredClone(fixture)
   case 'save_state':sessionStorage.setItem('saved',JSON.stringify(d.data));return
   case 'inspect':return sessionStorage.noLimits?{auth:'chatgpt',models:['gpt-6.2-sol']}:
    {auth:'chatgpt',limits:{usedPercent:36,secondaryUsedPercent:host.runs.length===host.blockAfter?91:44,windowDurationMins:10080},
     models:['gpt-6.2-sol','gpt-6.3-astra','gpt-6.1-terra','gpt-6-luna']}
   case 'access_grant':host.grants.push(d.enable);return true
   case 'list_skills':return {installed:[],items:[]}
   case 'graph_refresh':return graph
   case 'memory_find':return {hits:[],total:4,count:0,next:null,graph,semantic:{state:'ready',indexed:4,total:4}}
   case 'estimate_tokens':return Math.ceil(d.text.length/3)
   case 'launch':{
    const index=host.runs.length
    const thread='stage-'+d.runId
    host.runs.push({id:d.id,runId:d.runId,...structuredClone(d.req)})
    d.events.onmessage({kind:'thread',thread})
    if(index===1)await new Promise(resolve=>host.release=resolve)
    return {thread,tokens:940+index,observations:[],text:replies[index%3]}
   }
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})

const modal=page.locator('dialog[open]')
const editor=modal.locator('#team-editor')
const field=(name,i)=>editor.locator('[data-team="'+name+'"][data-step="'+i+'"]')
const click=async cmd=>(await modal.isVisible()?modal:page).locator('[data-do="'+cmd+'"]:visible').first().click()
const snap=async file=>{if(process.env.SHOTS)await page.screenshot({animations:'disabled',path:resolve(process.env.SHOTS,file+'.png')})}
const query='Добавь API статуса заказа, обнови интерфейс оплаты и проверь тесты.'
async function plan(text=query){
 await page.fill('#input',text)
 await page.press('#input','Enter')
 await editor.waitFor()
}
async function waitForTeam(id,state){
 await page.waitForFunction(([id,state])=>JSON.parse(sessionStorage.getItem('saved')||'null')?.projects[0].tasks.find(t=>t.id===id)?.team?.state===state,[id,state])
 return page.evaluate(id=>JSON.parse(sessionStorage.saved).projects[0].tasks.find(t=>t.id===id).team,id)
}
const runs=()=>page.evaluate(()=>window.host.runs)
const send=editor.locator('[data-do="ctx-send"]')

try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await click('mode');await click('modeSet:team')
 await plan('Разбери API, ничего не меняй.')
 for(const access of await editor.locator('.team-access').all())assert.match(await access.innerText(),/Только чтение/)
 await click('ctx-back')
 const narrow='Не меняй API, поправь UI без тестов и ревью.'
 await plan(narrow)
 assert.match(await editor.innerText(),/Интерфейс/)
 assert.doesNotMatch(await editor.innerText().then(s=>s.replace(narrow,'')),/Сервер и API|Проверка тестами|Независимое ревью/)
 await click('ctx-back')
 assert.equal(await page.inputValue('#input'),narrow)
 await plan()
 assert.deepEqual(await editor.locator('.team-step').evaluateAll(rows=>rows.map(r=>r.dataset.kind)),['work','work','verify'])
 assert.equal(await field('model',0).inputValue(),'gpt-6.3-astra')
 assert.equal(await field('model',1).inputValue(),'gpt-6.1-terra')
 assert.equal(await field('model',2).inputValue(),'gpt-6-luna')
 assert.match(await field('goal',0).inputValue(),/API статуса заказа/)
 assert.match(await field('goal',1).inputValue(),/интерфейс оплаты/)
 assert.equal(await page.inputValue('#team-limit'),'3')
 assert.equal(await page.inputValue('#team-reserve'),'10')
 assert.equal(await send.isEnabled(),true)
 await snap('team')
 await page.setViewportSize({width:760,height:590})
 assert.ok(await modal.evaluate(d=>d.scrollWidth<=d.clientWidth+1&&d.scrollHeight<=d.clientHeight+1))
 await page.setViewportSize({width:1340,height:850})
 await page.selectOption('#team-limit','2')
 assert.equal(await send.isDisabled(),true)
 await editor.locator('#team-alert').waitFor()
 await field('enabled',2).uncheck()
 assert.equal(await send.isEnabled(),true)
 await page.selectOption('#team-limit','3')
 await field('enabled',2).check()
 await page.selectOption('#team-reserve','20')
 await field('model',0).selectOption('gpt-6.2-sol')
 await field('effort',0).selectOption('medium')
 await field('goal',0).fill('')
 assert.equal(await send.isDisabled(),true)
 const goal='Добавь статус заказа в API. Сохрани совместимость с <OrderCard>.'
 await field('goal',0).fill(goal)
 await click('team-context:0')
 await click('ctx-prompt')
 const prompt=await modal.locator('#ctx-raw').textContent()
 assert.ok(prompt.includes(goal))
 await click('team-edit')
 assert.equal(await field('goal',0).inputValue(),goal)
 assert.equal(await modal.locator('ordercard').count(),0)
 assert.equal((await runs()).length,0)
 await click('ctx-send')
 await page.waitForFunction(()=>window.host.release!=null)
 await page.locator('.team-progress .team-status.active').waitFor()
 const first=await runs()
 assert.equal(first.length,2)
 assert.equal(first[0].prompt,prompt)
 assert.equal(first[0].effort,'medium')
 assert.match(first[1].prompt,/paymentState/)
 await snap('team-progress')
 await page.evaluate(()=>window.host.release())
 const complete=await waitForTeam('BS-043','done')
 assert.equal(complete.used,3)
 assert.equal(complete.reserve,20)
 assert.deepEqual(complete.steps.map(s=>s.state),['done','done','done'])
 const all=await runs()
 assert.equal(new Set(all.map(r=>r.runId)).size,3)
 assert.deepEqual(all.map(s=>[s.model,s.access]),[['gpt-6.2-sol','project'],['gpt-6.1-terra','project'],['gpt-6-luna','read']])
 assert.match(all[2].prompt,/paymentState/)
 assert.match(all[2].prompt,/PaymentStatus/)
 assert.match(all[2].prompt,/единым итогом/)
 await click('team-results')
 assert.equal(await modal.locator('#team-results .team-answer').count(),3)
 assert.match(await modal.innerText(),/Тесты проходят/)
 assert.equal(await modal.locator('ordercard').count(),0)
 await click('close')

 // A tighter secondary budget must stop the sequence before a new launch.
 await click('new')
 await click('access');await click('permit:full')
 await page.evaluate(()=>window.host.blockAfter=4)
 await plan()
 await click('ctx-send')
 const paused=await waitForTeam('BS-044','paused')
 assert.equal(paused.steps[0].state,'done')
 assert.equal((await runs()).length,4)
 assert.equal((await runs())[3].access,'full')
 await page.evaluate(()=>window.host.blockAfter=null)
 await click('team-resume')
 await editor.waitFor()
 assert.equal(await editor.locator('.team-step').count(),2)
 await click('ctx-send')
 const resumed=await waitForTeam('BS-044','done')
 assert.equal(resumed.steps.length,3)
 assert.equal(resumed.steps[0].message,paused.steps[0].message)
 const extra=(await runs()).slice(4)
 assert.deepEqual(extra.map(s=>s.access),['project','read'])
 assert.match(extra[0].prompt,/paymentState/)
 assert.deepEqual(await page.evaluate(()=>window.host.grants),[true,false])
 assert.deepEqual(await page.evaluate(()=>window.host.unexpected),[])

 // A single available model remains usable. Unknown limits require an explicit choice.
 await page.evaluate(()=>sessionStorage.noLimits='yes')
 await page.reload()
 await click('new')
 await click('access');await click('permit:read')
 await plan()
 assert.equal(await send.isDisabled(),true)
 assert.match(await editor.innerText(),/Нет данных о лимите/)
 for(const model of await editor.locator('[data-team="model"]').all())assert.equal(await model.inputValue(),'gpt-6.2-sol')
 for(const access of await editor.locator('.team-access').all())assert.match(await access.innerText(),/Только чтение/)
 await page.selectOption('#team-reserve','0')
 assert.equal(await send.isEnabled(),true)
 await click('ctx-back')
 assert.deepEqual(await runs(),[])
 assert.deepEqual(await page.evaluate(()=>window.host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Team planner, sequential handoffs, budgets, fresh permissions and resume: passed')
}catch(e){
 console.error(errors,(await page.locator('body').innerText()).slice(-1500))
 throw e
}finally{await browser.close()}
