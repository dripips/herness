// Production desktop UI, synthetic command streams, no shell or live server.
import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1250,height:770},locale:'ru-RU'})
page.setDefaultTimeout(5000)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',e=>{if(e.type()==='error')errors.push(e.text())})
await page.route(/^https?:/,r=>{errors.push(r.request().url());return r.abort()})
await page.addInitScript(()=>{
 const task={id:'QA-001',title:'Проверка',access:'project',state:'done',messages:[],log:[]}
 const profile={protocol:'ssh',host:'stage.example.test',name:'Стенд',user:'deploy',port:22,dir:'/',agents:false}
 const project={id:'p',name:'Демо',code:'QA',cwd:'/mock/qa',memo:[],pinned:[],counter:1,sel:task.id,tasks:[task],servers:[profile]}
 const host=window.host={commands:[],remote:[],saved:[],unexpected:[]}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return {projects:[project],pid:project.id,mode:'auto'}
   case 'save_state':host.saved.push(d.data);return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36},models:['gpt-6.2-sol']}
   case 'graph_refresh':return {ready:true,hits:[]}
   case 'memory_find':return {hits:[],graph:{hits:[]}}
   case 'list_skills':return []
   case 'workbench_files':if(d.action.op==='list')return {shell:'zsh',files:[]};break
   case 'workbench_run':{
    host.commands.push(d.command)
    if(d.command==='sleep 2'){
     d.events.onmessage('partial')
     return new Promise(resolve=>{host.run=d.id;host.done=resolve})
    }
    if(d.command==='boom')throw Error('testfailure <img src=x>')
    let output='\x1b[32m✓\x1b[0m project frontend\n\x1b[32m✓\x1b[0m project api\n\x1b[33m2 projects ready\x1b[0m\n'
    if(d.command==='huge')output='hello\n'.repeat(5000)
    if(d.command==='malicious')output='<script>no</script><img src=x onerror=alert()>'
    d.events.onmessage(output.slice(0,4))
    d.events.onmessage(output.slice(4))
    return {output,code:0,duration:1160,reason:'done'}
   }
   case 'workbench_stop':
    if(host.run===d.id)return host.done({duration:12,output:'stopped',reason:'stopped'})
    break
   case 'server_io':
    if(d.action.op==='list')return {names:[]}
    if(d.action.op==='exec'){
     host.remote.push([d.profile.host,d.action.text])
     return {text:'remote output'}
    }
  }
  host.unexpected.push(cmd)
  throw Error(cmd)
 }}}
})
const press=key=>page.keyboard.press(key)
const click=s=>page.locator(s).first().click()
const line=page.locator('#wb-command')
const run=async command=>{await line.fill(command);await press('Enter')}
try{
 await page.goto(pathToFileURL(resolve('dist/index.html')).href)
 await click('[data-do="workbench:console"]:visible')
 await line.fill('draft')
 await press('ArrowUp')
 assert.equal(await line.inputValue(),'draft')
 await run('npm run build')
 assert.equal(await page.locator('.term-c2').count(),2)
 assert.equal(await page.locator('.term-c3').count(),1)
 assert.match(await page.textContent('#wb-exit'),/Код выхода 0/)
 await press('Control+f')
 await page.locator('.term-find input').fill('✓ project ')
 assert.equal(await page.locator('.term-find span').textContent(),'1/2')
 await press('Enter')
 assert.equal(await page.locator('.term-find span').textContent(),'2/2')
 await press('Shift+Enter')
 assert.equal(await page.locator('.term-find span').textContent(),'1/2')
 await click('#wb-find-next')
 assert.equal(await page.locator('.term-find span').textContent(),'2/2')
 await press('Escape')
 assert.equal(await page.locator('.term-find').isVisible(),false)
 await line.fill('new draft')
 await press('ArrowUp')
 assert.equal(await line.inputValue(),'npm run build')
 await press('ArrowDown')
 assert.equal(await line.inputValue(),'new draft')
 await run('malicious')
 assert.equal(await page.locator('#wb-output img').count(),0)
 await run('boom')
 assert.match(await page.textContent('#wb-output'),/testfailure/)
 await press('Control+r')
 await page.locator('.term-history input').fill('npm')
 await press('ArrowDown')
 await press('Enter')
 assert.equal(await line.inputValue(),'npm run build')
 assert.equal(await page.evaluate(()=>host.commands.length),3)
 await press('Shift+Enter')
 await page.keyboard.type('next')
 await press('Enter')
 assert.equal(await page.evaluate(()=>host.commands.at(-1)),'npm run build\nnext')
 await run('sleep 2')
 await page.locator('#wb-stop').waitFor()
 assert.match(await page.textContent('#wb-output'),/partial/)
 await press('Control+c')
 assert.match(await page.textContent('#wb-exit'),/Остановлено/)
 await press('Control+l')
 assert.equal(await page.textContent('#wb-output'),'')
 await run('huge')
 await page.locator('#wb-output').focus()
 await press('Home')
 await click('#wb-tail')
 await click('#wb-history')
 await click('#wb-history-clear')
 assert.equal(await page.locator('#wb-history').isDisabled(),true)
 await click('#wb-maximize')
 assert.match(await page.locator('#wb-maximize').getAttribute('title'),/Развернуть/)
 await click('#wb-hide-terminal')
 assert.equal(await line.isVisible(),false)
 await click('#modal header [data-do="close"]')
 await click('[data-do="servers"]:visible')
 await click('.srv-connect')
 await page.fill('#srv-cmd','pwd')
 await click('#srv-run')
 assert.match(await page.innerText('#srv-output'),/remote output/)
 assert.deepEqual(await page.evaluate(()=>host.remote),[['stage.example.test','pwd']])
 assert.equal(await page.locator('#srv-history').isEnabled(),true)
 await press('Control+r')
 assert.equal(await page.locator('.term-items button').count(),1)
 await press('Escape')
 for(const width of [320,390,760,1024]){
  await page.setViewportSize({width,height:640})
  await page.locator('.term').waitFor()
  assert.deepEqual(await page.evaluate(()=>Array.from(document.querySelectorAll('.term,.term-entry,.term-head,.term-foot,.term-screen'))
   .filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.className)),[])
 }
 assert.deepEqual(await page.evaluate(()=>host.unexpected),[])
 assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(host.saved)),/npm run build|remote output/)
 assert.deepEqual(errors,[])
 console.log('Terminal: ANSI streams, literal output, find, history, draft, multi-line, stop, clear, scroll, dock and isolated SSH passed')
}finally{await browser.close()}
