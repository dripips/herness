// Shared by the local and remote editors. No CDN imports or external language services.
import {Compartment, EditorState} from '@codemirror/state'
import {EditorView, drawSelection, dropCursor, showPanel, highlightActiveLine,
 highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers,
 rectangularSelection, runScopeHandlers} from '@codemirror/view'
import {defaultKeymap, history, historyKeymap, indentWithTab} from '@codemirror/commands'
import {closeBrackets, closeBracketsKeymap} from '@codemirror/autocomplete'
import {HighlightStyle, StreamLanguage, bracketMatching, foldGutter,
 foldKeymap, indentOnInput, indentUnit, syntaxHighlighting} from '@codemirror/language'
import {SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery,
 gotoLine, highlightSelectionMatches, openSearchPanel, replaceAll, replaceNext,
 search, searchKeymap, setSearchQuery} from '@codemirror/search'
import {tags as t} from '@lezer/highlight'
import {javascript} from '@codemirror/lang-javascript'
import {html} from '@codemirror/lang-html'
import {css} from '@codemirror/lang-css'
import {json} from '@codemirror/lang-json'
import {markdown} from '@codemirror/lang-markdown'
import {python} from '@codemirror/lang-python'
import {rust} from '@codemirror/lang-rust'
import {sql} from '@codemirror/lang-sql'
import {yaml} from '@codemirror/lang-yaml'
import {c, cpp, csharp, dart, java, kotlin, objectiveC} from '@codemirror/legacy-modes/mode/clike'
import {shell} from '@codemirror/legacy-modes/mode/shell'
import {powerShell} from '@codemirror/legacy-modes/mode/powershell'
import {toml} from '@codemirror/legacy-modes/mode/toml'
import {go} from '@codemirror/legacy-modes/mode/go'
import {swift} from '@codemirror/legacy-modes/mode/swift'
import {xml} from '@codemirror/legacy-modes/mode/xml'
import {dockerFile} from '@codemirror/legacy-modes/mode/dockerfile'
import {properties} from '@codemirror/legacy-modes/mode/properties'
import {nginx} from '@codemirror/legacy-modes/mode/nginx'
import {ruby} from '@codemirror/legacy-modes/mode/ruby'
import {diff} from '@codemirror/legacy-modes/mode/diff'

function language(path){
 const name=path.split('/').pop().toLowerCase()
 if(name==='nginx.conf')return StreamLanguage.define(nginx)
 if(name==='dockerfile'||name.startsWith('dockerfile.'))return StreamLanguage.define(dockerFile)
 const ext=name.split('.').pop()
 switch(ext){
  case 'js':case 'mjs':case 'cjs':case 'jsx':return javascript({jsx:true})
  case 'ts':case 'mts':case 'cts':case 'tsx':return javascript({typescript:true,jsx:ext==='tsx'})
  case 'html':case 'htm':case 'vue':case 'svelte':return html()
  case 'css':case 'scss':case 'less':return css()
  case 'json':case 'jsonl':case 'jsonc':return json()
  case 'md':case 'markdown':case 'mdx':return markdown()
  case 'py':case 'pyi':return python()
  case 'rs':return rust()
  case 'sql':return sql()
  case 'yaml':case 'yml':return yaml()
 }
 const modes={c,h:c,cpp,cc:cpp,hpp:cpp,cs:csharp,dart,java,kt:kotlin,kts:kotlin,m:objectiveC,
  sh:shell,bash:shell,zsh:shell,zshrc:shell,bashrc:shell,ps1:powerShell,psm1:powerShell,
  toml,go,swift,xml,svg:xml,plist:xml,ini:properties,properties,env:properties,rb:ruby,diff,patch:diff}
 return Object.hasOwn(modes,ext)?StreamLanguage.define(modes[ext]):[]
}

const palette=HighlightStyle.define([
 {tag:[t.keyword,t.modifier,t.operatorKeyword],color:'#803496'},
 {tag:[t.string,t.special(t.string),t.regexp,t.url,t.attributeValue],color:'#a03720'},
 {tag:[t.bool,t.null,t.number,t.literal,t.atom],color:'#006c58'},
 {tag:[t.function(t.variableName),t.function(t.propertyName),t.heading],color:'#174c9d'},
 {tag:[t.attributeName,t.propertyName,t.labelName,t.variableName],color:'#184976'},
 {tag:[t.typeName,t.className,t.namespace,t.tagName],color:'#007069'},
 {tag:t.comment,color:'#657266',fontStyle:'italic'},
 {tag:t.link,color:'#155aa3',textDecoration:'underline'},
 {tag:t.strong,fontWeight:'700'}, {tag:t.emphasis,fontStyle:'italic'},
 {tag:t.inserted,color:'#087656'}, {tag:[t.deleted,t.invalid],color:'#ac3020'}
])
const phrases=EditorState.phrases.of({
 close:'Закрыть',
 'Control character':'Управляющий символ','Selection deleted':'Выделение удалено',
 'Fold line':'Свернуть блок','Unfold line':'Развернуть блок','folded code':'Свёрнутый код',
 unfold:'Развернуть','Folded lines':'Свёрнуты строки','Unfolded lines':'Развёрнуты строки',to:'по',
 'current match':'Текущее совпадение','on line':'на строке',
 'replaced match on line $':'Замена на строке $','replaced $ matches':'Заменено совпадений — $'
})

// Use CodeMirror's query state and commands with a compact panel. The controls
// are static. Search strings and file contents only ever go into text/value.
function findPanel(view){
 const dom=document.createElement('div')
 dom.className='cm-search'
 dom.innerHTML=`<div class="ce-row">
  <div class="ce-field"><input name="search" main-field="true" placeholder="Найти" aria-label="Найти в файле" autocomplete="off" spellcheck="false">
   <span class="ce-count" role="status"></span>
   <button type="button" name="case" title="Учитывать регистр" aria-label="Учитывать регистр">Aa</button>
   <button type="button" name="word" title="Слово целиком" aria-label="Слово целиком"><u>ab</u></button>
   <button type="button" name="re" title="Регулярное выражение" aria-label="Регулярное выражение">.*</button>
  </div>
  <button type="button" name="prev" title="Назад (Shift + Enter)" aria-label="Предыдущее совпадение">↑</button>
  <button type="button" name="next" title="Далее (Enter)" aria-label="Следующее совпадение">↓</button>
  <button type="button" name="close" title="Закрыть (Esc)" aria-label="Закрыть поиск">×</button>
 </div>
 <div class="ce-row"><div class="ce-field"><input name="replace" placeholder="Заменить на" aria-label="Заменить на" autocomplete="off" spellcheck="false"></div>
  <button type="button" name="replace">Заменить</button><button type="button" name="replaceAll">Заменить всё</button>
 </div>`
 const field=dom.querySelector('[name=search]'),replacement=dom.querySelector('input[name=replace]')
 const count=dom.querySelector('.ce-count')
 const button=name=>dom.querySelector('button[name="'+name+'"]')
 const flags={case:'caseSensitive',word:'wholeWord',re:'regexp'}
 const current=()=>getSearchQuery(view.state)
 function sync(){
  const query=current()
  if(field.value!==query.search)field.value=query.search
  if(replacement.value!==query.replace)replacement.value=query.replace
  for(const [name,key] of Object.entries(flags))button(name).setAttribute('aria-pressed',String(query[key]))
  replacement.closest('.ce-row').hidden=view.state.readOnly
  let matches=0
  if(query.valid){
   const cursor=query.getCursor(view.state)
   while(matches<=999&&!cursor.next().done)matches++
  }
  const total=matches>999?'999+':String(matches)
  count.dataset.label=!query.search?'':!query.valid?'Проверь выражение':!matches?'Нет совпадений':'Совпадений · '
  count.title=count.dataset.label+(matches?total:'')
  count.textContent=!query.search?'':!query.valid?'!':total
  count.setAttribute('aria-label',count.title)
  count.classList.toggle('ce-miss',matches===0)
  for(const name of ['next','prev','replace','replaceAll'])button(name).disabled=!matches
 }
 function commit(flag){
  const {caseSensitive,wholeWord,regexp}=current()
  const values={caseSensitive,wholeWord,regexp}
  if(flag)values[flag]=!values[flag]
  const query=new SearchQuery({search:field.value,replace:replacement.value,literal:true,...values})
  view.dispatch({effects:setSearchQuery.of(query)})
 }
 for(const [name,key] of Object.entries(flags))button(name).onclick=()=>commit(key)
 dom.oninput=()=>commit()
 button('prev').onclick=()=>findPrevious(view)
 button('next').onclick=()=>findNext(view)
 // The last replacement disables both buttons. Keep focus in the panel
 // so Escape returns to the editor instead of closing the whole workspace.
 button('replace').onclick=()=>{replacement.focus();replaceNext(view)}
 button('replaceAll').onclick=()=>{replacement.focus();replaceAll(view)}
 button('close').onclick=()=>closeSearchPanel(view)
 dom.onkeydown=e=>{
  if(e.isComposing)return
  if(runScopeHandlers(view,e,'search-panel'))e.preventDefault()
  else if(e.key==='Enter'&&(e.target===field||e.target===replacement)){
   e.preventDefault()
   if(e.target===replacement)replaceNext(view)
   else (e.shiftKey?findPrevious:findNext)(view)
  }
 }
 return {dom,top:true,mount(){sync();field.select()},update(u){
  if(u.docChanged||u.startState.readOnly!==u.state.readOnly||getSearchQuery(u.startState)!==current())sync()
 }}
}

export function createEditor(parent,{label='Текст файла',onSave,onChange,onPosition}={}){
 parent.classList.add('desk-code')
 const access=new Compartment(),wrapping=new Compartment(),jump=new Compartment()
 let wrapLines=false
 const wrapMode=()=>wrapLines?EditorView.lineWrapping:[]
 const permissions=locked=>[EditorState.readOnly.of(!!locked),EditorView.editable.of(!locked)]
 const report=state=>{
  const head=state.selection.main.head,line=state.doc.lineAt(head)
  onPosition?.(line.number,head-line.from+1)
 }
 function stateFor({path='',text='',readOnly=true}){
  const indent=/^(?:\t| {2,8}(?=\S))/m.exec(text)?.[0]||(/\.(?:py|rs|swift|java|cs)$/.test(path)?'    ':'  ')
  return EditorState.create({doc:text,extensions:[
   phrases,jump.of([]),access.of(permissions(readOnly)),wrapping.of(wrapMode()),language(path),syntaxHighlighting(palette),
   EditorState.tabSize.of(4),indentUnit.of(indent),EditorState.allowMultipleSelections.of(true),
   EditorView.contentAttributes.of({'aria-label':label,tabindex:'0',spellcheck:'false',autocapitalize:'off',autocorrect:'off'}),
   lineNumbers(),highlightSpecialChars(),highlightActiveLine(),highlightActiveLineGutter(),
   history(),foldGutter(),drawSelection(),dropCursor(),rectangularSelection(),
   indentOnInput(),bracketMatching(),closeBrackets(),highlightSelectionMatches(),
   search({top:true,literal:true,createPanel:findPanel}),
   keymap.of([...closeBracketsKeymap,...searchKeymap.filter(k=>k.run!==gotoLine),
    {key:'Mod-Alt-g',run:goToLine},...defaultKeymap,...historyKeymap,...foldKeymap,indentWithTab]),
   EditorView.updateListener.of(u=>{
    if(u.docChanged)onChange?.(u.state.doc.toString())
    if(u.selectionSet||u.docChanged)report(u.state)
   })
  ]})
 }
 const view=new EditorView({parent,state:stateFor({})})
 // A synchronous panel avoids dispatching a dialog result into a different
 // document after a tab switch. Rows and columns both start at one.
 function closeLine(){
  const panel=view.dom.querySelector('.cm-goto-line')
  if(!panel)return false
  if(panel.contains(document.activeElement))view.focus()
  view.dispatch({effects:jump.reconfigure([])})
  return true
 }
 function find(){closeLine();openSearchPanel(view)}
 function goToLine(){
  closeSearchPanel(view)
  const field=view.dom.querySelector('.cm-goto-line input')
  if(field){field.select();return true}
  const dom=document.createElement('div')
  dom.className='cm-goto-line'
  dom.innerHTML=`<label>Строка<input name="line" class="cm-textfield" autocomplete="off" placeholder="12:4" title="Строка или строка и столбец, например 12:4"></label>
    <button type="button" class="cm-button">Перейти</button>
    <button type="button" class="cm-dialog-close" aria-label="Закрыть переход">×</button>`
  const input=dom.querySelector('input')
  input.value=view.state.doc.lineAt(view.state.selection.main.head).number
  function move(){
   const match=/^([1-9]\d*)(?::([1-9]\d*))?$/.exec(input.value.trim())
   if(!match){input.setAttribute('aria-invalid','true');input.select();return}
   const doc=view.state.doc,line=doc.line(Math.min(+match[1],doc.lines))
   const anchor=Math.min(line.to,line.from+Number(match[2]||1)-1)
   closeLine()
   view.dispatch({selection:{anchor},effects:EditorView.scrollIntoView(anchor,{y:'center'})})
  }
  dom.querySelector('.cm-button').onclick=move
  dom.querySelector('.cm-dialog-close').onclick=closeLine
  input.oninput=()=>input.removeAttribute('aria-invalid')
  dom.onkeydown=e=>{
   if(e.isComposing)return
   if(e.key==='Escape'){e.preventDefault();closeLine()}
   if(e.key==='Enter'&&e.target===input){e.preventDefault();move()}
  }
  view.dispatch({effects:jump.reconfigure(showPanel.of(()=>({dom,top:true,mount:()=>input.select()})))})
  return true
 }
 // Use physical keys as well so the shortcuts also work on Russian layouts.
 view.dom.addEventListener('keydown',e=>{
  if(e.isComposing||e.altKey||e.shiftKey||!(e.ctrlKey||e.metaKey))return
  if(!['KeyS','KeyF','KeyG'].includes(e.code))return
  e.preventDefault()
  e.stopPropagation()
  if(e.code==='KeyF')find()
  else if(e.code==='KeyG')goToLine()
  else if(e.isTrusted&&!e.repeat&&!view.state.readOnly)onSave?.()
 },true)
 return {
  open(file){
   view.setState(stateFor(file))
   view.scrollDOM.scrollTop=view.scrollDOM.scrollLeft=0
   report(view.state)
  },
  value:()=>view.state.doc.toString(),
  setReadOnly(value){
   if(view.state.readOnly!==!!value)view.dispatch({effects:access.reconfigure(permissions(value))})
  },
  focus:()=>view.focus(),
  find,goToLine,
  wrap(value){
   wrapLines=!!value
   view.dispatch({effects:wrapping.reconfigure(wrapMode())})
  },
  closePanel:()=>closeLine()||closeSearchPanel(view),
  capture(){
   // Dialog callbacks belong to one file. Keep undo, selection, folding and
   // scroll tied to its editor state when the active tab changes.
   closeLine()
   closeSearchPanel(view)
   return {state:view.state,scroll:view.scrollSnapshot()}
  },
  restore({state,scroll},{readOnly=state.readOnly}={}){
   view.setState(state)
   view.dispatch({effects:[access.reconfigure(permissions(readOnly)),wrapping.reconfigure(wrapMode()),scroll]})
   report(view.state)
  },
  destroy:()=>view.destroy()
 }
}

