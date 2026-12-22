// Production UI and CSP, with project files and Tauri IPC kept entirely in memory.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {chromium} from 'playwright-core'

const origin='https://preview.test'
const csp=JSON.parse(readFileSync('src-tauri/tauri.conf.json')).app.security.csp
const bundle=new Map(['index.html','app.css','marked.js','purify.js','app.js','code-editor.js'].map(name=>[
 '/'+name,{body:readFileSync(resolve('dist',name)),contentType:name.endsWith('.html')?'text/html':name.endsWith('.css')?'text/css':'text/javascript'}
]))
const readme=`# Витрина обжарочной «Север»

Витрина для заказа **свежего кофе**. В каталоге можно выбрать сорт, способ приготовления и размер пачки.

## Быстрый старт

Установи зависимости и запусти проект в режиме разработки.

\`\`\`sh
npm ci
npm run dev
\`\`\`

> Изменения в \`catalog.json\` появляются на витрине сразу после сохранения.

## Способы доставки

| Способ | Срок | Стоимость |
| :--- | :--- | ---: |
| Самовывоз | В день обжарки | Бесплатно |
| Курьер | 1–2 дня | 350 ₽ |
| Почта | 3–5 дней | 450 ₽ |

## Перед публикацией

- [x] Сверить цены в корзине
- [ ] Проверить расчёт доставки

[Порядок публикации](docs/release.markdown)
`
const html=`<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <title>Север · Кофе</title>
  <link rel="stylesheet" href="assets/catalog.css">
</head>
<body>
  <header>
    <b>Север✳</b>
    <nav>Кофе　 Доставка　 О нас</nav>
    <span>Корзина　(0)</span>
  </header>
  <main>
    <section>
      <small>Лот 07　/　Эфиопия</small>
      <h1>Гуджи</h1>
      <p>Лёгкий кофе для фильтра с нотами жасмина, спелого персика и мёда.</p>
      <strong>980 ₽　<span>250 г</span></strong>
      <button>В корзину　＋</button>
    </section>
    <aside><div>Север✳<em>Гуджи</em>ETHIOPIA　/　250 G</div></aside>
  </main>
  <footer>
    <div>Обработка<b>Натуральная</b></div>
    <div>Обжарка<b>Светлая</b></div>
    <div>Высота<b>2 100 м</b></div>
  </footer>
  <img src="./assets/mark.png" alt="Метка">
</body>
</html>`
const css=`
body{margin:0;color:#342617;font:15px system-ui;background:#fffdf9}
header,footer{display:flex;align-items:center;justify-content:space-between;margin:0 6%;padding:22px 0}
header{border-bottom:1px solid #34261733;font-size:14px}
header b{font:bold 30px Georgia;letter-spacing:-2px}
main{display:grid;grid-template-columns:1fr 1fr;padding:5% 6%;align-items:center;gap:6%}
small{font-size:12px;letter-spacing:2px;text-transform:uppercase}
h1{font:normal clamp(58px,9vw,100px)/1 Georgia;margin:20px 0;letter-spacing:-.06em}
p{font:18px/1.5 system-ui;max-width:330px;color:#685844}
strong{display:block;font-size:24px;margin:26px 0 16px}
strong span{font-size:16px;font-weight:400}
button{background:#352617;color:white;border:0;border-radius:28px;padding:14px 30px;font:16px system-ui}
aside{display:grid;place-items:center;min-height:385px;background:#ffe5cb}
aside div{transform:rotate(8deg);width:170px;height:228px;color:#462311;background:linear-gradient(90deg,#c55f29,#fa9c60 12%,#ffb079 21%,#fa985c 80%,#db672f 97%,#ec7c3d);border-block:10px double #dd7137;box-shadow:14px 22px 18px #b15d284f;display:grid;place-items:center;font:10px monospace;letter-spacing:1px}
aside div::first-line{font-size:15px}
em{font:italic 38px Georgia;letter-spacing:-2px}
footer{border-top:1px solid #34261733;font-size:13px;color:#685844}
footer b{display:block;font-size:17px;color:#342617;margin-top:8px}
@media(max-width:700px){nav{display:none}main{display:flex;flex-direction:column;align-items:stretch;gap:30px}aside{min-height:330px}footer{flex-wrap:wrap;gap:16px}}
`
const files={
 'README.md':readme,
 'docs/release.markdown':'# Публикация витрины\n\n![Метка](../assets/mark.png)\n\nПроверь каталог и обнови витрину.',
 'index.html':html,
 'info.HTM':`<style>h2{font-size:28px}</style><h2>Пункты выдачи</h2>
    <script>document.body.dataset.executed="yes"</script>
    <img alt="Удалённая картинка" src="https://unused.invalid/remote.png">`,
 'delivery.ts':'export const fee = 350\n'
}
const browser=await chromium.launch({channel:'chrome',headless:true})
const context=await browser.newContext({viewport:{width:1376,height:960},locale:'ru-RU',serviceWorkers:'block'})
const page=await context.newPage()
page.setDefaultTimeout(5000)
const errors=[]
page.on('pageerror',e=>errors.push(String(e)))
page.on('console',e=>{if(e.type()==='error')errors.push(e.text())})
await context.route('**/*',r=>{
 const url=new URL(r.request().url()),asset=bundle.get(url.pathname)
 if(url.origin===origin&&asset)return r.fulfill({...asset,headers:{'Content-Security-Policy':csp}})
 errors.push(url.href)
 return r.abort()
})
await page.addInitScript(({files,css})=>{
 if(window!==window.top)return
 const task={id:'SHOP-001',title:'Доставка кофе',access:'project',state:'done',messages:[],log:[]}
 const cwd='/fixture/coffee'
 const project={id:'p',name:'Кофейня «Север»',cwd,code:'SHOP',memo:[],pinned:[],counter:1,sel:task.id,tasks:[task]}
 const host=window.host={assets:[],changes:[],unexpected:[],dirty:false}
 window.__TAURI__={event:{listen(){}},core:{Channel:class Channel{},invoke:async(cmd,d)=>{
  switch(cmd){
   case 'load_state':return {pid:'p',mode:'auto',projects:[project]}
   case 'editor_dirty':host.dirty=d.dirty;return
   case 'save_state':return
   case 'inspect':return {auth:'chatgpt',limits:{usedPercent:36},models:['gpt-6.2-sol']}
   case 'graph_refresh':return {ready:true,hits:[]}
   case 'memory_find':return {hits:[],total:0,count:0,next:null,graph:{ready:true,hits:[]}}
   case 'list_skills':return []
   case 'workbench_files':{
    const {op,path}=d.action
    if(d.cwd!==cwd)throw Error('wrong project')
    if(op==='list'){
     const names=Object.keys(files).filter(name=>name.startsWith(path?path+'/':'')).map(name=>name.slice(path?path.length+1:0)).filter(name=>!name.includes('/'))
     const dirs=path?[]:[{name:'assets',dir:true},{name:'docs',dir:true}]
     return {shell:'zsh',files:[...dirs,...names.map(name=>({name}))]}
    }
    if(op==='read'&&Object.hasOwn(files,path))return {version:'v1',writable:true,text:files[path],eol:'LF'}
    if(op==='save'){host.changes.push(d.action);return {version:'v2'}}
    if(op==='preview'){
     host.assets.push(path)
     if(path==='assets/catalog.css')return {mime:'text/css',text:css}
     if(path==='assets/mark.png')return {mime:'image/png',data:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='}
    }
    host.unexpected.push([op,path])
    throw Error('Unexpected '+op+' '+path)
   }
   default:host.unexpected.push(cmd);throw Error(cmd)
  }
 }}}
},{files,css})
const mode=name=>page.locator(`.desk-modes [data-mode="${name}"]`)
const active=name=>page.locator(`.desk-modes [data-mode="${name}"][aria-pressed=true]`).waitFor()
const open=name=>page.locator('#wb-list button').filter({hasText:name}).click()
const tab=name=>page.locator('.desk-tab [data-tab]').filter({hasText:name}).click()
const code=page.locator('#wb-editor .cm-content')
const markdown=page.locator('.desk-preview .desk-markdown')
const frame=page.frameLocator('.desk-preview iframe')
const edit=async value=>{
 await code.focus()
 await code.press(process.platform==='darwin'?'Meta+a':'Control+a')
 await page.keyboard.insertText(value)
}
const shot=async name=>{
 if(!process.env.PREVIEW_SHOTS)return
 await page.evaluate(()=>document.fonts.ready)
 await page.screenshot({path:resolve(process.env.PREVIEW_SHOTS,name+'.png'),animations:'disabled'})
}
const fit=async()=>assert.ok(await page.locator('#modal').evaluate(node=>
 [node,...node.querySelectorAll('.desk-main,.desk-editor,.desk-bar')].every(e=>e.scrollWidth<=e.clientWidth+1)))
const loaded=async image=>{
 await image.waitFor({state:'attached'})
 assert.equal(await image.evaluate(async el=>{await el.decode();return el.naturalWidth}),1)
}

try{
 await page.goto(origin+'/index.html')
 await page.locator('[data-do="workbench"]:visible').first().click()
 await page.click('#wb-hide-terminal')
 await open('README.md')
 await active('preview')
 assert.equal(await markdown.locator('h1').innerText(),'Витрина обжарочной «Север»')
 assert.equal(await markdown.locator('tbody tr').count(),3)
 assert.equal(await markdown.locator('pre code').innerText().then(s=>s.trim()),'npm ci\nnpm run dev')
 assert.ok(await markdown.locator('blockquote').isVisible())
 assert.ok(await code.isHidden())
 await shot('markdown')
 const link=markdown.locator('a',{hasText:'Порядок публикации'})
 await link.scrollIntoViewIfNeeded()
 const top=()=>page.locator('.desk-preview').evaluate(el=>el.scrollTop)
 const scrolled=await top()
 assert.ok(scrolled>0)
 await link.click()
 await markdown.locator('h1',{hasText:'Публикация витрины'}).waitFor()
 assert.equal(await page.textContent('#wb-path'),'docs/release.markdown')
 await loaded(markdown.locator('img'))
 await tab('README.md')
 await markdown.locator('h1').waitFor()
 assert.ok(Math.abs((await top())-scrolled)<3)
 await markdown.locator('h1').scrollIntoViewIfNeeded()
 await mode('code').click()
 await active('code')
 assert.ok(await markdown.isHidden())
 assert.ok(await code.isVisible())
 await code.press(process.platform==='darwin'?'Meta+Shift+v':'Control+Shift+v')
 await active('preview')
 await mode('split').click()
 await active('split')
 await markdown.locator('h1').waitFor()
 assert.ok(await code.isVisible())
 const divider=page.locator('.desk-preview-divider')
 await divider.press('ArrowRight')
 assert.equal(await divider.getAttribute('aria-valuenow'),'55')
 await divider.dblclick()
 assert.equal(await divider.getAttribute('aria-valuenow'),'50')
 await code.focus()
 await shot('markdown-split')
 const updated=readme.replace('Витрина обжарочной','Каталог обжарочной')
 await edit(updated)
 await markdown.locator('h1',{hasText:'Каталог обжарочной'}).waitFor()
 assert.deepEqual(await page.evaluate(()=>host.changes),[])
 assert.ok(await page.evaluate(()=>host.dirty))
 await open('delivery.ts')
 assert.ok(await mode('preview').isHidden())
 assert.ok(await markdown.isHidden())
 await tab('README.md')
 await active('split')
 await markdown.locator('h1',{hasText:'Каталог обжарочной'}).waitFor()
 await page.click('#wb-save')
 assert.deepEqual(await page.evaluate(()=>host.changes),[{op:'save',path:'README.md',text:updated,version:'v1'}])
 await open('index.html')
 await active('preview')
 await frame.locator('h1',{hasText:'Гуджи'}).waitFor()
 const sandbox=await page.locator('.desk-preview iframe').getAttribute('sandbox')
 assert.ok(sandbox!==null&&!sandbox.includes('allow-scripts'))
 await loaded(frame.locator('img'))
 assert.equal(await frame.locator('body').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(255, 253, 249)')
 assert.ok(await page.evaluate(()=>host.assets.includes('assets/catalog.css')))
 await shot('html')
 await mode('split').click()
 await active('split')
 await frame.locator('h1').waitFor()
 assert.ok(await code.isVisible())
 await shot('html-split')
 await edit(html.replace('<h1>Гуджи','<h1>Сидамо'))
 await frame.locator('h1',{hasText:'Сидамо'}).waitFor()
 assert.equal(await page.evaluate(()=>host.changes.length),1)
 await open('info.HTM')
 await active('preview')
 await frame.locator('h2',{hasText:'Пункты выдачи'}).waitFor()
 assert.equal(await frame.locator('body').getAttribute('data-executed'),null)
 assert.equal(await frame.locator('script').count(),0)
 assert.equal(await frame.locator('h2').evaluate(el=>getComputedStyle(el).fontSize),'28px')
 await tab('index.html')
 await active('split')
 await frame.locator('h1',{hasText:'Сидамо'}).waitFor()
 await page.click('.desk-back')
 await page.click('[data-do="workbench"]:visible')
 await active('split')
 await frame.locator('h1',{hasText:'Сидамо'}).waitFor()
 assert.equal(await page.evaluate(()=>host.dirty),true)
 await tab('README.md')
 await markdown.locator('h1').scrollIntoViewIfNeeded()
 for(const width of [760,390,320]){
  await page.setViewportSize({width,height:750})
  await fit()
  await mode('preview').click()
  await markdown.locator('h1').waitFor()
  await fit()
  if(width===390)await shot('preview-narrow')
  await mode('split').click()
  await fit()
 }
 assert.equal(page.url(),origin+'/index.html')
 assert.deepEqual(await page.evaluate(()=>host.unexpected),[])
 assert.deepEqual(errors,[])
 console.log('Предпросмотр • Markdown, HTML, изоляция, локальные ресурсы, ссылки, вкладки, черновики, сохранение и узкие панели')
}catch(error){
 console.error(errors,await page.evaluate(()=>({path:document.querySelector('#wb-path')?.textContent,assets:host.assets,unexpected:host.unexpected})))
 throw error
}finally{await browser.close()}
