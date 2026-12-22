import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1340,height:850}})
const errors=[]
page.setDefaultTimeout(3500)
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
await page.addInitScript(()=>{
 const running=new Map(),history=[],answers=[]
 window.testbed={running,history,answers,
  finish:(id,failed)=>{const job=running.get(id);running.delete(id)
    if(failed)job.reject(Error('Прервано'))
    else job.resolve({thread:'thread-'+id,text:'Всё готово',tokens:100})},
  question:id=>running.get(id).events.onmessage({kind:'question',key:'q1',questions:[
    {id:'platform',question:'Для какой платформы собрать приложение?',header:'Платформа',isOther:false,
      options:[{label:'Обе',description:'macOS и Windows'},{label:'Windows',description:'Только ПК'}]},
    {id:'name',question:'Как назвать сборку?',header:'Имя сборки',options:[],isOther:true}
  ]})
 }
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
   switch(cmd){
    case 'load_state':return JSON.parse(sessionStorage.getItem('saved')||'{}')
    case 'save_state':sessionStorage.setItem('saved',JSON.stringify(d.data));return
    case 'inspect':return {auth:'chatgpt',models:['gpt-6.2-sol','gpt-6.3-astra','gpt-6-luna','gpt-6.1-terra']}
    case 'choose_folder':return window.testbed.root||{name:'Beta',cwd:'/tmp/beta'}
    case 'list_skills':return []
    case 'launch':
     history.push({id:d.id,runId:d.runId,...d.req})
     d.events.onmessage({kind:'thread',thread:'thread-'+d.id})
     return new Promise((resolve,reject)=>{running.set(d.id,{...d,resolve,reject})})
    case 'answer_question':{
     const job=running.get(d.id)
     if(!job||job.runId!==d.runId||job.req.cwd!==d.cwd)throw Error('Incorrect answer routing')
     answers.push(d)
     if(answers.length===1)return job.events.onmessage({kind:'answerError',key:'q1',text:'Проверь ответ'})
     job.events.onmessage({kind:'resolved',key:'q1'});return
    }
    case 'stop':
     if(running.get(d.id).runId!==d.runId)throw Error('Incorrect stop routing')
     window.testbed.finish(d.id,true);return
    default:throw Error('Unexpected '+cmd)
   }
 }}}
 if(!sessionStorage.getItem('saved'))sessionStorage.setItem('saved',JSON.stringify({pid:'one',projects:[
  {id:'one',code:'PRO',counter:0,name:'Herness',cwd:'/tmp/one',tasks:[],memo:[],pinned:[]}
 ]}))
})
const sel=s=>page.locator(s)
const click=async cmd=>(await sel('dialog').isVisible()?sel('dialog'):page).locator('[data-do="'+cmd+'"]:visible').first().click()
const send=async txt=>{await page.fill('#input',txt);await page.press('#input','Enter')}
const snapshot=async name=>{if(process.env.SHOTS)await page.screenshot({path:resolve(process.env.SHOTS,name+'.png')})}
const waitRun=id=>page.waitForFunction(id=>window.testbed.running.has(id),id)
const finish=(id,fail=false)=>page.evaluate(([id,fail])=>window.testbed.finish(id,fail),[id,fail])
const state=()=>page.evaluate(()=>JSON.parse(sessionStorage.getItem('saved')))
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await send('Подготовь сборку Herness')
 await waitRun('PRO-001')
 await page.evaluate(()=>window.testbed.question('PRO-001'))
 await sel('.status.waiting').waitFor()
 await click('answer')
 await sel('.question-card [role=alert]').waitFor()
 assert.equal(await page.evaluate(()=>window.testbed.answers.length),0)
 await sel('.q-choice').first().click()
 await page.fill('.question-card textarea','Декабрь')
 await snapshot('question')
 await click('new')
 await click('access');await click('permit:full')
 assert.equal(await sel('.warning-bar').count(),0)
 await click('permit:read')
 await click('mode');await click('modeSet:eco')
 await send('Покажи список тестов')
 await sel('.status.queued').waitFor()
 await click('portable-open');assert.equal(await sel('[data-do="portable-task"]').count(),0);await click('close')
 await click('new')
 await click('mode');await click('modeSet:auto')
 await send('Изучи структуру')
 await sel('.status.queued').waitFor()
 await click('new');await send('Эту задачу заберу из очереди')
 await click('withdraw')
 assert.equal(await sel('#input').inputValue(),'Эту задачу заберу из очереди')
 await click('board');await snapshot('queue')
 await click('folder')
 await send('Другая папка')
 await waitRun('BETA-001')
 assert.deepEqual(await page.evaluate(()=>Array.from(window.testbed.running.keys())),['PRO-001','BETA-001'])
 await click('inbox-open');await click('inbox-filter:waiting');await snapshot('events')
 await sel('.inbox-link').first().click()
 assert.equal(await sel('.question-card textarea').inputValue(),'Декабрь')
 await page.setViewportSize({width:760,height:590});await snapshot('question-compact')
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),760)
 await page.setViewportSize({width:1340,height:850})
 await finish('BETA-001')
 await page.waitForFunction(()=>document.querySelector('.inbox-badge').textContent==='1')
 await click('answer');assert.match(await sel('.question-card [role=alert]').innerText(),/Проверь ответ/)
 await click('answer');await sel('.status.active').waitFor()
 assert.deepEqual(await page.evaluate(()=>window.testbed.answers[1].answer),{key:'q1',answers:{platform:'Обе',name:'Декабрь'}})
 await finish('PRO-001');await waitRun('PRO-002')
 const run=await page.evaluate(()=>window.testbed.history.at(-1))
 assert.equal(run.model,'gpt-6-luna');assert.equal(run.effort,'low');assert.equal(run.access,'read')
 await finish('PRO-002');await waitRun('PRO-003')
 await click('task:PRO-003')
 await page.evaluate(()=>window.testbed.question('PRO-003'))
 await click('decline')
 assert.deepEqual(await page.evaluate(()=>window.testbed.answers.at(-1).answer),{key:'q1',decline:true})
 await click('new');await send('Следующая задача')
 await sel('.status.queued').waitFor()
 await click('task:PRO-003');await click('stop')
 await sel('.status.paused').waitFor()
 assert.equal((await state()).projects[0].tasks[0].state,'paused')
 assert.equal(await page.evaluate(()=>window.testbed.running.size),0)
 await click('task:PRO-005');await click('withdraw');await click('send');await waitRun('PRO-005')
 await click('new');await send('Проверить паузу после ошибки')
 await sel('.status.queued').waitFor()
 await finish('PRO-005',true);await sel('.status.paused').waitFor()
 await click('withdraw');await click('send');await waitRun('PRO-006')
 await page.evaluate(()=>window.testbed.question('PRO-006'))
 await click('new');await send('Не надо запускать после перезапуска')
 await sel('.status.queued').waitFor()
 // The queue renders before its save completes. Restart from the intended
 // persisted snapshot, not the preceding empty composer.
 await page.waitForFunction(()=>{
  const saved=JSON.parse(sessionStorage.getItem('saved'))
  const p=saved.projects.find(project=>project.id==='one')
  const queued=p.tasks.find(t=>t.id==='PRO-007')
  return saved.pid===p.id&&p.sel==='PRO-007'&&queued?.state==='queued'&&
   queued.pending?.text==='Не надо запускать после перезапуска'&&
   p.tasks.some(t=>t.id==='PRO-006'&&t.state==='waiting')
 })
 await page.reload();await sel('.status.paused').waitFor()
 assert.equal(await page.evaluate(()=>window.testbed.history.length),0)
 assert.equal((await state()).projects[0].tasks[1].state,'paused')
 await click('withdraw');assert.equal(await sel('#input').inputValue(),'Не надо запускать после перезапуска')
 await click('mode');await click('modeSet:deep')
 await click('send');await waitRun('PRO-007')
 await finish('PRO-007');await waitRun('PRO-007')
 await finish('PRO-007',true)
 await sel('[data-do="retryReview"]').waitFor()
 await click('retryReview');await waitRun('PRO-007')
 const passes=await page.evaluate(()=>window.testbed.history.map(r=>r.access))
 assert.deepEqual(passes,['project','read','read'])
 assert.equal(await sel('.user-msg').count(),1)
 await page.evaluate(()=>window.testbed.root={name:'Nested',cwd:'/tmp/one/nested'})
 await click('folder');await send('Не начинать параллельно во вложенной папке')
 assert.equal(await sel('#input').inputValue(),'Не начинать параллельно во вложенной папке')
 assert.equal(await page.evaluate(()=>window.testbed.history.length),3)
 await finish('PRO-007');await click('project:one')
 await sel('.status.done').waitFor()
 assert.deepEqual(errors,[])
 console.log('Concurrent projects, FIFO, answers, cancellation and restart with simulated host: passed')
}catch(e){console.error(errors,(await page.locator('body').innerText()).slice(-900));throw e}
finally{await browser.close()}
