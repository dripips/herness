import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850},locale:'ru-RU'})
page.setDefaultTimeout(4000)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
await page.addInitScript(()=>{
 const model=(id,description,extras={})=>({id,description,defaultReasoningEffort:'medium',
  supportedReasoningEfforts:['low','medium','high'],inputModalities:['text'],...extras})
 const h=window.host={runs:[],used:41,info:[
  model('old','Legacy fast coding model'),
  model('swift','Fast and affordable model for easier tasks.'),
  model('atlas','Our most capable model.',{isDefault:true}),
  model('delta','Fast model for coding and everyday work.'),
  model('optic','Visual understanding and computer use.',{inputModalities:['text','image'],supportedReasoningEfforts:['low']})
 ]}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return {mode:'auto',pid:'local',projects:[{id:'local',cwd:'/tmp/project',name:'Demo Shop',code:'BS',counter:0,tasks:[],memo:[],pinned:[]}]}
   case 'save_state':h.saved=d.data;return
   case 'inspect':return {auth:'chatgpt',modelInfo:structuredClone(h.info),models:h.info.map(m=>m.id),limits:{usedPercent:h.used}}
   case 'choose_attachments':return h.files||[{id:'abc'.repeat(10)+'12',size:12806,name:'Корзина.png',kind:'image'}]
   case 'list_skills':return []
   case 'estimate_tokens':return 110
   case 'launch':h.runs.push(d.req)
    if(h.blockOnce){
     h.blockOnce=false
     await new Promise(resolve=>h.release=resolve)
    }
    if(h.capacity===d.req.model){h.capacity='';throw Error('Selected model is at capacity.')}
    return {thread:'id-'+d.id,text:'Готово',tokens:50}
   default:throw Error(cmd)
  }
 }}}
})
const click=async cmd=>(await page.locator('dialog').isVisible()?page.locator('dialog'):page).locator('[data-do="'+cmd+'"]:visible').first().click()
const input=page.locator('#input')
const snap=async name=>{if(process.env.SHOTS)await page.screenshot({path:resolve(process.env.SHOTS,name+'.png')})}
const runs=()=>page.evaluate(()=>host.runs)
const pick=async (text,id)=>{
 await input.fill(text)
 await page.locator('#auto-route b').waitFor()
 assert.equal(await page.locator('#auto-route b').innerText(),id)
}
const send=async(state='done')=>{
 await input.press('Enter')
 await page.locator('.status.'+state).waitFor()
}
const reload=async()=>{await click('account');await click('refresh');await click('close')}
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await pick('Исправь опечатку в комментарии','swift')
 await pick('Добавь обработчик события','delta')
 await pick('Привет!','swift')
 await pick('Где хранится статус заказа?','swift')
 assert.match(await page.locator('#auto-route').innerText(),/низкая/)
 await pick('Где хранится статус заказа и добавь поле?','delta')
 await pick('Как называется обработчик миграции?','atlas')
 await pick('Добавь расписание встреч','delta')
 assert.doesNotMatch(await page.locator('#auto-route').innerText(),/ревью/i)
 await pick('Исправь опечатку в заголовке и устрани двойное списание при оплате','atlas')
 assert.match(await page.locator('#auto-route').innerText(),/ревью/i)
 await pick('Исправь опечатку в описании оплаты','swift')
 await pick('Сделай миграцию базы данных','atlas')
 assert.match(await page.locator('#auto-route').innerText(),/ревью/i)
 await pick('Нарисуй картинку с котёнком на дереве','optic')
 await pick('Измени схему оплаты и исправь повторное списание','atlas')
 assert.match(await page.locator('#auto-route').innerText(),/ревью/)
 await click('mode')
 assert.doesNotMatch(await page.locator('[data-do="modeSet:auto"]').innerText(),/astra|sol|luna|terra/i)
 await click('close')
 assert.equal((await runs()).length,0)
 await send()
 let r=await runs()
 assert.deepEqual(r.map(x=>[x.model,x.effort,x.access]),[['atlas','high','project'],['delta','high','read']])
 await pick('Продолжай','atlas')
 await pick('Проверь оплату без изменений','atlas')
 await send()
 assert.equal((await runs()).length,3)
 await click('new')
 await pick('Проверь обработчик событий','delta')
 await click('attach-pick')
 await pick('Посмотри, почему обрезалась подпись','optic')
 await click('context');await click('ctx-prompt')
 assert.match(await page.locator('#ctx-raw').innerText(),/Корзина\.png/)
 await click('ctx-send');await page.locator('.status.done').waitFor()
 r=await runs()
 assert.equal(r.at(-1).model,'optic')
 assert.deepEqual(r.at(-1).images,['abc'.repeat(10)+'12'])
 assert.equal(r.at(-1).effort,'low')
 await click('new')
 await page.evaluate(()=>{host.info=host.info.filter(m=>m.id!=='optic')})
 await reload()
 await click('attach-pick')
 await input.press('Enter')
 await page.locator('#auto-route .auto-warning').waitFor()
 assert.equal((await runs()).length,4)
 assert.equal(await page.locator('.attach-chip').count(),1)
 await click('attach-remove:0')
 // Descriptions change without any change in ids. Routing must follow the capabilities.
 await page.evaluate(()=>{
  const a=host.info.find(m=>m.id==='atlas'),b=host.info.find(m=>m.id==='delta')
  ;[a.description,b.description]=[b.description,a.description]
  host.used=87
 })
 await reload()
 await pick('Реализуй миграцию базы','delta')
 await pick('Напиши функцию вычисления суммы','atlas')
 assert.match(await page.locator('#auto-route').innerText(),/13%/)
 await page.evaluate(()=>host.capacity='atlas')
 await send('error')
 assert.equal((await runs()).length,5)
 assert.equal((await runs()).at(-1).effort,'low')
 await click('retry')
 assert.notEqual(await page.locator('#auto-route b').innerText(),'atlas')
 assert.equal((await runs()).length,5)
 // Preview the same interface against a fixture in the installed catalog format.
 await page.reload()
 await page.evaluate(()=>{
  host.info=[
   {id:'gpt-6.2-sol',description:'Fast, go-to model for coding and everyday work.'},
   {id:'gpt-6.3-astra',description:'Our most capable and intuitive model.',isDefault:true},
   {id:'gpt-6.1-terra',description:'Efficient model that excels at visual understanding and computer use.'},
   {id:'gpt-6-luna',description:'Fast and affordable model for easier tasks.'}
  ]
 })
 await reload()
 await pick('Проверь миграцию базы заказов и исправь повторную оплату','GPT 6.3 Astra')
 await click('mode');await snap('auto');await click('close')
 await click('attach-pick')
 await pick('Посмотри, почему съехала кнопка в корзине','GPT 6.1 Terra')
 await snap('composer')
 await page.setViewportSize({width:1120,height:680})
 await snap('composer-compact')
 assert.match(await page.locator('#route-graph').innerText(),/Terra/)
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),1120)
 await page.setViewportSize({width:1340,height:850})
 await pick('Исправь повторную оплату заказа','GPT 6.3 Astra')
 await send()
 const passes=await runs()
 assert.equal(passes.length,2)
 for(const run of passes)assert.deepEqual(run.images,['abc'.repeat(10)+'12'])
 await click('new')
 await click('mode');await click('modeSet:team')
 await click('attach-pick')
 await input.fill('Обнови интерфейс и проверь тесты')
 await input.press('Enter')
 await page.locator('#team-editor').waitFor()
 const steps=await page.locator('[data-team=enabled]:checked').count()
 await click('ctx-send')
 await page.locator('.status.done').waitFor()
 const team=(await runs()).slice(2)
 assert.equal(team.length,steps)
 for(const run of team)assert.deepEqual(run.images,['abc'.repeat(10)+'12'])
 await click('new')
 await click('mode');await click('modeSet:auto')
 await page.evaluate(()=>host.files=[{id:'secret-fixture',name:'sample.conf',text:'test\n'.repeat(600)+'password=example-only',kind:'text',size:3021}])
 await click('attach-pick')
 await input.press('Enter')
 await page.locator('.ctx-warning').filter({hasText:'секреты'}).waitFor()
 await click('ctx-back')
 assert.equal((await runs()).length,2+steps)
 assert.equal(await page.locator('.attach-chip').count(),1)

 // A confirmed preview may wait while the same model loses its high effort.
 // The receipt must describe the actual launch, including after a refresh.
 await page.reload()
 await page.evaluate(()=>{
  host.info=[{id:'solo',description:'Fast model for coding.',defaultReasoningEffort:'medium',
   supportedReasoningEfforts:['low','medium','high'],inputModalities:['text']}]
  host.blockOnce=true
 })
 await reload()
 await pick('Изучи структуру каталогов','solo')
 await input.press('Enter')
 await page.waitForFunction(()=>!!host.release)
 await click('new')
 await pick('Проверь оплату без изменений','solo')
 await click('context')
 assert.match(await page.locator('#ctx-panel .ctx-meta').innerText(),/высокая/)
 await click('ctx-send')
 await page.locator('.queue-card').waitFor()
 assert.equal((await runs()).length,1)
 const depths=levels=>page.evaluate(levels=>{
  host.info[0].supportedReasoningEfforts=levels
  host.info[0].defaultReasoningEffort=levels.includes('medium')?'medium':levels[0]
 },levels)
 await depths(['low']);await reload()
 await page.evaluate(()=>host.release())
 await page.locator('.status.done').waitFor()
 assert.deepEqual((await runs()).map(x=>[x.model,x.effort]),[['solo','medium'],['solo','low']])
 const saved=()=>page.evaluate(()=>host.saved.projects[0].tasks[0])
 assert.equal((await saved()).last.effort,'low')
 await click('route')
 assert.match(await page.locator('dialog[open]').innerText(),/solo · (low|низкая)/i)
 await snap('queue-effort')
 await click('close')

 // With only low available, even the high-risk work and review use low.
 await click('new')
 await pick('Исправь двойное списание при оплате','solo')
 assert.match(await page.locator('#auto-route').innerText(),/низкая.*Ревью/)
 await send()
 assert.deepEqual((await runs()).slice(2).map(x=>[x.effort,x.access]),[['low','project'],['low','read']])
 assert.equal((await saved()).last.reviewEffort,'low')
 // All team controls, the saved steps and the results must agree with the host.
 await click('new')
 await click('mode');await click('modeSet:team')
 const teamText='Добавь API статуса заказа, обнови интерфейс оплаты и проверь тесты.'
 await input.fill(teamText)
 await input.press('Enter')
 const editor=page.locator('#team-editor')
 await editor.waitFor()
 const options=await editor.locator('[data-team=effort]').evaluateAll(selects=>
  selects.map(s=>[s.value,[...s.options].map(o=>o.value)]))
 assert.deepEqual(options,Array(3).fill(['low',['low']]))
 await snap('team-effort-only-low')
 await click('ctx-send')
 await page.locator('.status.done').waitFor()
 const actual=(await runs()).slice(4).map(x=>x.effort)
 assert.deepEqual(actual,['low','low','low'])
 assert.deepEqual((await saved()).team.steps.map(s=>s.effort),actual)
 assert.equal((await saved()).last.effort,'low')
 await click('team-results')
 const rows=await page.locator('#team-results .team-data').allInnerTexts()
 assert.equal(rows.length,3)
 for(const line of rows)assert.match(line,/solo · низкая/i)
 await snap('team-effort-results')
 await click('close')
 // Each team stage re-inspects the catalogue even without a manual refresh.
 await click('new')
 await depths(['low','medium','high']);await reload()
 await input.fill(teamText);await input.press('Enter')
 await editor.waitFor()
 assert.equal(await editor.locator('[data-team=effort]').first().inputValue(),'high')
 await depths(['low'])
 await click('ctx-send')
 await page.locator('.status.done').waitFor()
 assert.deepEqual((await runs()).slice(7).map(x=>x.effort),actual)
 assert.deepEqual((await saved()).team.steps.map(s=>s.effort),actual)
 assert.equal((await saved()).last.effort,'low')
 assert.deepEqual(errors,[])
 console.log('Auto selection, continuation, reviewer, multimodal compatibility, effort, budget, catalog changes and capacity passed')
}finally{await browser.close()}
