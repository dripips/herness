import {chromium} from 'playwright-core'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'

const app=pathToFileURL(resolve('Herness-phone.html')).href
const browser=await chromium.launch({channel:'chrome',headless:true})
const errors=[]

async function check(width,height,preview=false){
 const page=await browser.newPage({viewport:{width,height},isMobile:width<500,hasTouch:width<500,reducedMotion:'reduce'})
 page.setDefaultTimeout(4500)
 page.on('pageerror',e=>errors.push(String(e)))
 page.on('console',m=>{if(['warning','error'].includes(m.type()))errors.push(m.text())})
 await page.route(/^https?:/,route=>{errors.push(route.request().url());return route.abort()})
 page.on('websocket',socket=>errors.push(socket.url()))
 const button=name=>page.locator('[data-act="'+name+'"]:visible').first()
 const click=name=>button(name).click()
 const layout=async screen=>{
  const clipped=await page.evaluate(()=>[document.documentElement,document.body,
   ...document.querySelectorAll('main,section,header,footer,nav,dialog[open],button,.result')]
   .filter(el=>el.clientWidth&&el.scrollWidth>el.clientWidth+1&&getComputedStyle(el).textOverflow!=='ellipsis')
   .map(el=>[el.tagName,el.className,el.clientWidth,el.scrollWidth]))
  assert.deepEqual(clipped,[],width+'px · '+screen)
  if(preview&&['home','question'].includes(screen))
   await page.screenshot({path:resolve(process.env.SHOTS,'phone-'+screen+'.png')})
 }
 try{
  await page.goto(app)
  await button('device:pc').waitFor()
  await page.evaluate(()=>document.fonts.ready)
  await layout('home')
  await click('device:pc')
  await layout('projects')
  await click('project:box')
  const tag='<img src=x alt="каталог">'
  await page.fill('#message',preview?'Проверь, почему заказ иногда оплачивается дважды.':'Проверь карточку товара '+tag)
  await click('send')
  await button('answer:0').waitFor()
  await layout('question')
  if(preview)return
  assert((await page.locator('body').innerText()).includes(tag))
  assert.equal(await page.locator('img[src="x"]').count(),0)
  await click('events')
  await layout('events')
  await page.locator('[data-act^="jump:"]:visible').first().click()
  await click('answer:0')
  await page.locator('.result').first().waitFor()
  await layout('result')
  await click('home')
  await click('device:mac')
  await click('project:box')
  await page.locator('#message').waitFor()
  assert.equal(await page.locator('.result').count(),0)
  assert(!(await page.locator('body').innerText()).includes(tag))
  await click('home')
  await click('toggle:pc')
  assert(await button('device:pc').isDisabled())
  await layout('offline')
 }catch(error){
  console.error(width+'×'+height,errors,(await page.locator('body').innerText()).slice(-800))
  throw error
 }finally{await page.close()}
}
try{
 for(const [w,h] of [[390,844],[320,680],[1440,900]])await check(w,h)
 if(process.env.SHOTS)await check(390,844,true)
 assert.deepEqual(errors,[])
 console.log('Offline phone prototype: passed')
}finally{await browser.close()}
