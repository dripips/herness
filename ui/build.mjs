import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
const out=process.cwd();

process.chdir(fileURLToPath(new URL('.',import.meta.url)))
const read=(f)=>fs.readFileSync(f,'utf8');
const arch=read('architecture.js')
const lib=(process.env.HERNESS_MODULES||'../node_modules')+'/', inter=lib+'@fontsource-variable/inter/', luc=lib+'lucide-static/';
let icons='eye house file-type file-json-2 folder-search chevrons-down-up panel-bottom wrap-text braces text-cursor-input arrow-left-to-line arrow-right-to-line chevron-up server folder-tree files save file-pen-line chart-no-axes-combined file-down network hard-drive-upload paperclip image file-x file-code-2 file bell bell-off square square-arrow-out-up-right pencil trash-2 pin minus notepad-text inbox folder-git-2 hard-drive arrow-down-to-line send-horizontal circle-x cpu circle-plus maximize minimize circle-arrow-up calendar-clock chevrons-right monitor laptop monitor-check monitor-play monitor-smartphone smartphone refresh-cw arrow-left-right cloud-check cloud-sync cloud-off wifi-off wifi shield shield-alert shield-check shield-off shield-lock key-round panel-left panel-right search plus brain circuit-board folder folder-open layers-3 layers chevron-down chevron-right chevron-left chevrons-up-down package box boxes hexagon leaf blocks puzzle compass settings-2 settings menu message-square messages-square columns-3 columns-2 circle-help circle-pause play pause check circle-check circle circle-dashed clock-3 circle-dot loader loader-circle calendar-days file-code file-text file-diff git-branch git-commit-horizontal arrow-up arrow-right arrow-up-right arrow-down rotate-ccw ellipsis ellipsis-vertical x list-checks shield-check sparkles terminal square-terminal activity toggle-left gauge book-open book-open-text external-link copy git-pull-request database lock key-round split workflow network bot download arrow-left corner-down-left corner-down-right wand-sparkles sliders-horizontal zap mouse-pointer-click keyboard triangle-alert info user clock history lightbulb check-check bookmark archive code-xml git-compare-arrows scan-eye circle-stop square-check-big square-pen link-2 git-fork folder-plus git-merge message-circle layout-dashboard rows-3 list-filter receipt-text list-tree chart-no-axes-column chart-pie badge-check'.split(' ')
const symbols=Array.from(new Set(icons)).map(id=>{const f=luc+'icons/'+id+'.svg'; if(!fs.existsSync(f)){console.log(id);return ''}return '<symbol id="i-'+id+'" viewBox="0 0 24 24">'+read(f).replace(/^[\s\S]*?<svg[^>]*>/,'').replace('</svg>','')+'</symbol>'}).join('')
const fonts=['latin','cyrillic'].map((l,i)=>'@font-face{font-family:Inter; font-style:normal; font-display:swap; font-weight:100 900; src:url(data:font/woff2;base64,'+fs.readFileSync(inter+'files/inter-'+l+'-wght-normal.woff2').toString('base64')+') format("woff2"); unicode-range:'+(i?'U+0400-052F,U+2116':'U+0000-00FF,U+2000-206F,U+20AC,U+2190-21FF')+'}').join('\n')
const page=`<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Herness · Макет</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'">
<link rel="icon" href="data:,">
<style>${fonts}
${read('style.css')+read('extra.css')+read('devices.css')}</style></head>
<body>
<svg style="position:absolute;width:0;height:0" aria-hidden="true">${symbols}</svg>
<div id="workspace"></div>
<dialog id="modal" aria-labelledby="modal-heading"></dialog>
<div id="toast" role="status"></div>
<script>
'use strict';
${arch}
${read('common.js')}
${read('data.js')}
${read('devices.js')}
${read('app.js')}
${read('panels.js')}
${read('actions.js')}
</script>
<!-- ${(read(luc+'LICENSE')+'\n'+read(inter+'LICENSE')).replaceAll('--','–')} -->
</body></html>`
if(process.argv.includes('--phone')){
  const phone=page.replace('Herness · Макет','Herness · Телефон · Макет')
    .replace(/<style>[\s\S]*?<\/style>/,()=>'<style>'+fonts+'\n'+read('phone.css')+'</style>')
    .replace(/<script>[\s\S]*?<\/script>/,()=>"<script>'use strict';\n"+read('common.js')+'\n'+read('phone.js')+'</script>')
  fs.writeFileSync(out+'/Herness-phone.html',phone)
}
else if(!process.argv.includes('--desktop')) fs.writeFileSync(out+'/Herness.html',page);
else {
  const dist=out+'/dist/'
  const version=JSON.parse(read('../package.json')).version
  fs.mkdirSync(dist,{recursive:true})
  const save=(file,data)=>fs.writeFileSync(dist+file,data)
  save('index.html',`<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Herness</title><link rel="stylesheet" href="app.css">
</head><body>
<svg style="position:absolute;width:0;height:0" aria-hidden="true">${symbols}</svg>
<div id="workspace"></div>
<dialog id="modal" aria-labelledby="modal-heading"></dialog><div id="toast" role="status"></div>
<script src="marked.js"></script><script src="purify.js"></script><script src="app.js"></script>
</body></html>`)
  // Bundle at build time. The desktop opens the editor locally on first use.
  const {build}=await import('esbuild')
  const bundle=await build({entryPoints:['code-editor.mjs'],bundle:true,format:'iife',globalName:'HernessCode',
    target:['safari16','chrome110'],minify:true,metafile:true,write:false,nodePaths:[path.resolve(lib)]})
  save('code-editor.js',bundle.outputFiles[0].contents)
  const licenses=new Set()
  for(const file of Object.keys(bundle.metafile.inputs)){
   const pkg=file.match(/(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//)
   if(!pkg)continue
   const license=['LICENSE','LICENSE.md','LICENSE.txt'].find(name=>fs.existsSync(pkg[1]+'/'+name))
   if(!license)throw Error('Missing license for '+pkg[2])
   licenses.add(pkg[2]+'\n'+read(pkg[1]+'/'+license))
  }
  save('app.css',[fonts,...['style','extra','devices','portable','desktop','inbox','queue','followups','memory','outcomes','context','skills','team','link','link-notes','routing','attachments','live','computer','agents','generated','dialogs','direct','changes','forge','companion','servers','theme','workbench','code-editor','terminal','preview'].map(s=>read(s+'.css'))].join('\n'))
  save('app.js',"(()=>{'use strict';\nconst appVersion="+JSON.stringify(version)+";\nconst deskMarkdownStyles="+JSON.stringify(read('preview-markdown.css'))+";\n"+['common','portable','orchestrator','routing','attachments','live','computer','agents','inbox','queue','followups','memory','timeline','outcomes','import','desktop','plan','context','skill-match','skills','team','team-run','link','link-notes','link-view','relay-setup','generated','direct','changes','forge','remote-forge','remote-workspace','phone-media','phone-terminal','companion','terminal','explorer','preview-markdown','preview-html','preview','workbench','servers','insights','commands'].map(f=>read(f+'.js')).join('\n;\n')+'\n})();')
  save('marked.js',read(lib+'marked/lib/marked.umd.js'))
  save('purify.js',read(lib+'dompurify/dist/purify.min.js'))
  save('licenses.txt',[luc,inter,lib+'marked/',lib+'dompurify/'].map(root=>read(root+'LICENSE')).concat([...licenses]).join('\n'))
}
