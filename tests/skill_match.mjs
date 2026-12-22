import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const rules=readFileSync(new URL('../ui/skill-match.js',import.meta.url),'utf8')
const other={id:'other',cwd:'/empty'},p={id:'one',cwd:'/one'},catalog={}
const {skillRules,chosenSkills,getSkills,suggestedSkills}=runInNewContext(rules+
 '\n;({skillRules,chosenSkills,getSkills,suggestedSkills})',{
 catalog,project:()=>null,task:()=>null,
 invoke:async(cmd,{cwd})=>{
  assert.equal(cmd,'list_skills')
  const installed=cwd===p.cwd
  return {installed:installed?[...skillRules.map(s=>s.id),'test-driven-development']:[],
   items:skillRules.map(s=>({id:s.id,status:installed?'installed':'available'}))}
 }
})
await getSkills(p);await getSkills(other)
const samples={
 'payment-retry':'Как защититься от двойной оплаты?',
 'db-migration':'Проверь миграцию БД на тестовых данных',
 'accessibility':'Проверь доступность формы с клавиатуры',
 'code-review':'Сделай ревью патча',
 'api-contract':'Проверь ответ API',
 'ui-layout':'Почини адаптивную вёрстку',
 'debug':'При запуске приложение падает',
 'regression':'Добавь регрессионный тест'
}
for(const [id,q] of Object.entries(samples)){
 assert.equal(suggestedSkills(other,q)[0].id,'herness-'+id,q)
 assert.equal(chosenSkills(p,q)[0],'herness-'+id,q)
 assert.equal(suggestedSkills(p,q).length,0)
 assert.equal(chosenSkills(other,q).length,0)
}
for(const q of ['Исправь опечатку','Проверь доступность базы','Перенеси контракт в архив','Помоги с миграцией с React на Vue','Сделай без ревью и без тестов','Show preview']){
 assert.equal(suggestedSkills(other,q).length,0,q)
}
const t={messages:[{role:'user',text:'Проверь миграцию SQLite'},{role:'assistant',text:'API'},{role:'user',text:'Давай'}]}
assert.equal(suggestedSkills(other,'Делаем!',t)[0].id,'herness-db-migration')
t.outdated={'user:0':true}
assert.equal(suggestedSkills(other,'Делаем!',t).length,0)
catalog[other.id]=['test-driven-development']
assert.equal(suggestedSkills(other,'Добавь тест').length,0)
assert.equal(chosenSkills(other,'Добавь тест')[0],'test-driven-development')
const all=Object.values(samples).join('. ')
const chosen=chosenSkills(p,all)
assert.equal(chosen.length,5)
assert.equal(new Set(chosen).size,5)
assert.equal(chosenSkills(p,'$herness-accessibility')[0],'herness-accessibility')
console.log('Eight skill routes, similar requests, existing equivalents, follow-ups and project separation: passed')
