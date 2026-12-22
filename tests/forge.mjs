import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright-core'

const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1360,height:840},locale:'ru-RU'})
page.setDefaultTimeout(4500)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
await page.route(/^https?:/,route=>{errors.push(route.request().url());route.abort()})
await page.addInitScript(()=>{
 const task={id:'SHOP-001',title:'Проверить расчёт налога',messages:[],observations:[],log:[],state:'done',access:'project',offerChanges:true}
 const project={id:'shop',cwd:'/mock/ParcelLab',name:'ParcelLab',code:'SHOP',counter:1,tasks:[task],sel:task.id,memo:[],pinned:[]}
 const sha='a'.repeat(40)
 const host=window.host={calls:[],previews:[],unexpected:[],sha}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return structuredClone({mode:'eco',pid:project.id,projects:[project]})
   case 'save_state':return
   case 'inspect':return {auth:'chatgpt',models:['gpt-6.2-sol'],limits:{usedPercent:20,windowDurationMins:10080}}
   case 'list_skills':return []
   case 'memory_find':return {hits:[],graph:{hits:[]}}
   case 'graph_refresh':return {ready:true,nodes:12}
   case 'change_repos':return {repos:['.','apps/orders','lib/empty']}
   case 'change_list':{
    const info={branch:d.repo==='lib/empty'?'':'fix/tax',commit:sha,base:'origin/stable',files:[]}
    if(!d.branch)return info
    host.previews.push(d)
    if(host.previewDelay)await new Promise(r=>host.resolvePreview=r)
    if(host.previewError)throw Error('Missing local base')
    return {...info,base:host.previewBase??info.base,commit:host.previewSha??sha,truncated:!!host.truncated,files:[
     {scope:'branch',path:'src/total.ts',status:'M'},
     {scope:'branch',path:'test/<img src=x>.ts',status:'A'},
     ...(host.mixed?[{scope:'unstaged',path:'only-local.ts',status:'M'}]:[])]}
   }
   case 'forge':{
    host.calls.push(structuredClone(d))
    const {action,title}=d.request
    if(action==='list'){
     if(host.delay)await new Promise(r=>host.release=r)
     if(host.offline)throw Error('Для этого сервера нужен вход в GitLab')
     if(d.repo==='.')return {origin:'github.com/acme/demo',projectId:3,target:'main',kind:'PR',published:sha,items:[
      {number:19,title:'Fix <img src=x>',target:'next',sha,draft:false},
      {number:20,title:'Draft',target:'main',sha,draft:true}]}
     return {origin:'gitlab.example.test/acme/web/orders',projectId:7,target:host.defaultBranch||'stable',kind:'MR',published:host.unpublished?null:host.remoteSha||sha,items:[]}
    }
    if(action==='publish'){
     if(host.rejectPush)throw Error('Публикация отклонена.')
     return {published:sha}
    }
    if(action==='create')return {title,number:53,target:'stable',sha,draft:false}
    if(action==='merge'){
     if(host.reject)throw Error('Ревизия изменилась')
     return {merged:true}
    }
    if(action==='open')return null
   }
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
})
const panel=page.locator('#changes .forge')
const btn=action=>panel.locator('[data-forge="'+action+'"]')
const click=action=>btn(action).first().click()
const repo=value=>page.locator('#change-repo').selectOption(value)
const calls=()=>page.evaluate(()=>host.calls)
const sha='a'.repeat(40)
const snap=async name=>{if(process.env.SHOTS)await page.screenshot({path:resolve(process.env.SHOTS,name+'.png'),animations:'disabled'})}
try{
 await page.goto(pathToFileURL(resolve(process.env.HERNESS_TEST_DIST||'dist','index.html')).href)
 await page.locator('[data-do="changes"]:visible').first().click()
 await btn('list').waitFor()
 assert.deepEqual(await calls(),[])
 await click('list')
 await btn('review').waitFor()
 assert.equal(await panel.locator('img').count(),0)
 assert.match(await panel.innerText(),/PR #19.*<img src=x>/)
 assert.equal(await btn('review').count(),1)
 await click('open')
 assert.equal((await calls()).at(-1).request.number,19)
 await click('review')
 assert.equal(await btn('merge').isDisabled(),true)
 assert.match(await panel.innerText(),/next/)
 await click('cancel')
 assert.deepEqual((await calls()).map(x=>x.request.action),['list','open'])
 await click('review')
 await panel.locator('[data-forge-confirm]').check()
 await page.evaluate(()=>host.reject=true)
 await click('merge')
 assert.match(await panel.innerText(),/Ревизия изменилась/)
 assert.equal(await btn('review').count(),0)
 await page.evaluate(()=>{host.reject=false;host.delay=true})
 await click('list')
 await repo('1')
 await page.evaluate(()=>{host.release();host.delay=false;host.offline=true})
 await click('list')
 assert.match(await panel.innerText(),/нужен вход/)
 assert.doesNotMatch(await panel.innerText(),/github.com/)
 await page.evaluate(()=>{host.offline=false;host.unpublished=true})
 await click('list')
 assert.match(await panel.innerText(),/подтвердить публикацию/)
 assert.equal(await btn('new').count(),0)
 const preview=panel.locator('.forge-preview')
 const approve=panel.locator('[data-forge-publish-confirm]')
 await page.evaluate(()=>host.defaultBranch='fix/tax')
 await click('list')
 assert.equal(await btn('push').count(),0)
 await page.evaluate(()=>{host.defaultBranch=null;host.previewBase='origin/main'})
 await click('list')
 await click('push')
 assert(await approve.isDisabled())
 assert(await btn('publish').isDisabled())
 assert.match(await preview.innerText(),/нужна локальная копия/)
 await click('cancel')
 await page.evaluate(()=>{host.previewBase=null;host.truncated=true})
 await click('push')
 assert(await approve.isDisabled())
 assert.match(await preview.innerText(),/Список неполный/)
 await click('cancel')
 await page.evaluate(()=>host.truncated=false)
 await click('push')
 assert.match(await panel.innerText(),/вся история ветки/)
 assert.match(await panel.innerText(),/origin\/fix\/tax/)
 assert.match(await preview.innerText(),/src\/total.ts/)
 assert(await btn('publish').isDisabled())
 await approve.check()
 await click('cancel')
 assert.equal((await calls()).filter(c=>c.request.action==='publish').length,0)
 await click('push')
 assert(!await approve.isChecked())
 await approve.check()
 await page.evaluate(()=>host.rejectPush=true)
 await click('publish')
 const common={origin:'gitlab.example.test/acme/web/orders',projectId:7,branch:'fix/tax',target:'stable',sha}
 assert.deepEqual((await calls()).at(-1).request,{action:'publish',...common,expected:null,confirmed:true})
 assert.match(await panel.innerText(),/Публикация отклонена/)
 assert.equal(await btn('push').count(),0)
 assert.equal(await btn('new').count(),0)
 await page.evaluate(()=>{host.unpublished=false;host.remoteSha='c'.repeat(40);host.rejectPush=false})
 await click('list')
 await click('push')
 await approve.check()
 await btn('publish').scrollIntoViewIfNeeded()
 await snap('forge-publish')
 await click('publish')
 assert.deepEqual((await calls()).at(-1).request,{action:'publish',...common,expected:'c'.repeat(40),confirmed:true})
 assert.equal((await calls()).filter(c=>c.request.action==='create').length,0)
 assert.match(await panel.innerText(),/Ветка опубликована/)
 await page.evaluate(()=>{host.previewBase='origin/main';host.remoteSha=null})
 await click('new')
 assert.match(await preview.innerText(),/проверь изменения в браузере/)
 assert.equal(await preview.locator('li').count(),0)
 await click('cancel')
 await page.evaluate(()=>{host.previewBase=null;host.previewError=true})
 await click('new')
 assert.match(await preview.innerText(),/проверь изменения в браузере/)
 await click('cancel')
 await page.evaluate(()=>{host.previewError=false;host.previewSha='b'.repeat(40)})
 await click('new')
 assert.match(await preview.innerText(),/коммит изменились/)
 await panel.locator('[data-forge-title]').fill('Проверить ревизию')
 assert(await btn('create').isDisabled())
 await click('cancel')
 await click('list')
 await page.evaluate(()=>{host.previewSha=null;host.previewDelay=true;host.mixed=true;host.truncated=true})
 await click('new')
 assert.equal(await btn('create').isDisabled(),true)
 const title='Учитывать налог при оплате'
 await panel.locator('[data-forge-title]').fill(title)
 assert(await btn('create').isDisabled())
 await page.evaluate(()=>host.resolvePreview())
 await preview.locator('li').first().waitFor()
 assert.deepEqual(await page.evaluate(()=>host.previews.at(-1)),{cwd:'/mock/ParcelLab',repo:'apps/orders',branch:true})
 assert.match(await preview.innerText(),/локальной копией origin\/stable.*устареть/)
 assert.match(await preview.innerText(),/Список неполный/)
 assert.deepEqual(await preview.locator('li bdi').allTextContents(),['src/total.ts','test/<img src=x>.ts'])
 assert.equal(await preview.locator('img').count(),0)
 assert.equal(await panel.locator('[data-forge-title]').inputValue(),title)
 await btn('create').scrollIntoViewIfNeeded()
 await snap('forge-create')
 await click('create')
 const created=(await calls()).at(-1)
 assert.equal(created.repo,'apps/orders')
 assert.equal(created.cwd,'/mock/ParcelLab')
 assert.deepEqual(created.request,{action:'create',title,...common})
 assert.match(await panel.innerText(),/MR !53/)
 await click('review')
 assert.equal(await btn('merge').isDisabled(),true)
 assert.match(await panel.innerText(),/Подтверждаю слияние MR !53 в stable/)
 await panel.locator('[data-forge-confirm]').check()
 await btn('merge').scrollIntoViewIfNeeded()
 await snap('forge-merge')
 await page.setViewportSize({width:540,height:610})
 assert(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
 await click('merge')
 assert.deepEqual((await calls()).at(-1).request,{action:'merge',number:53,confirmed:true,...common})
 assert.match(await panel.innerText(),/слит в stable/)
 assert.equal(await btn('review').count(),0)
 await repo('2')
 assert.equal(await btn('list').count(),0)
 assert.deepEqual(await page.evaluate(()=>host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Forge fixtures passed · nested GitLab, GitHub, branch preview, confirmed publish, create, open and SHA-bound merge')
} catch(e){
 console.error(errors,await panel.allInnerTexts())
 throw e
} finally{await browser.close()}
