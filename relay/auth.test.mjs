import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {makeAccount} from './auth.mjs'
import {start} from './server.mjs'

const password=randomBytes(28).toString('hex')
const login='test'
const account=await makeAccount(login,password)
async function setup(t,opts={}){
  const dir=mkdtempSync(join(tmpdir(),'relay-operator-'))
  let now=Date.now(),relay
  const accountFile=join(dir,'account')
  writeFileSync(accountFile,JSON.stringify(account))
  const restart=async()=>{
    await relay?.close()
    relay=await start({port:0,accountFile,clock:()=>now,dbPath:join(dir,'queue'),...opts})
  }
  t.after(async()=>{await relay?.close();rmSync(dir,{recursive:true,force:true})})
  await restart()
  const send=(path,body,headers={})=>fetch(relay.url+'/v1/'+path,{method:'POST',
    headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)})
  const challenge=async()=> (await (await send('challenge',{})).json()).challenge
  const poll=token=>send('poll',{after:0,to:'b'.repeat(64)},{Authorization:'Bearer '+token})
  return {send,challenge,poll,restart,accountFile,advance:ms=>now+=ms}
}

test('operator sign-in, one-use challenge, restart and session expiry',async t=>{
  const f=await setup(t)
  assert.ok(!JSON.stringify(account).includes(password))
  const req={login,password,challenge:await f.challenge()}
  const response=await f.send('login',req)
  assert.equal(response.status,200)
  const {token}=await response.json()
  assert.equal((await f.send('login',req)).status,401)
  assert.equal((await f.poll(token)).status,200)
  await f.restart()
  assert.equal((await f.poll(token)).status,200)
  f.advance(30*86400000)
  assert.equal((await f.poll(token)).status,401)
})
test('rate limit persists, expires, ignores untrusted forwarding, legacy access independent',async t=>{
  const token=randomBytes(32).toString('hex')
  const f=await setup(t,{token})
  for(let i=0;i<5;i++){
    const response=await f.send('login',{login,password:'bad',challenge:await f.challenge()},{'x-real-ip':'192.0.2.'+(i+1)})
    assert.equal(response.status,i===4?429:401)
  }
  await f.restart()
  assert.equal((await f.send('challenge',{})).status,429)
  assert.equal((await f.poll(token)).status,200)
  f.advance(901000)
  assert.equal((await f.send('login',{login,password,challenge:await f.challenge()})).status,200)
})
test('old or invalid challenge, malformed input, account change and proxy source',async t=>{
  const f=await setup(t,{trustProxy:true})
  const src={'x-real-ip':'192.0.2.1'}
  assert.equal((await f.send('challenge',{})).status,400)
  const challenge=async()=> (await (await f.send('challenge',{},src)).json()).challenge
  const c=await challenge()
  assert.equal((await f.send('login',{login,password,challenge:c},{'x-real-ip':'192.0.2.2'})).status,401)
  assert.equal((await f.send('login',{login,password,challenge:c.slice(0,-2)+'..'},src)).status,401)
  f.advance(61000)
  assert.equal((await f.send('login',{login,password,challenge:c},src)).status,401)
  assert.equal((await f.send('login',{tooBig:'a'.repeat(4096)},src)).status,413)
  const {token}=await (await f.send('login',{login,password,challenge:await challenge()},src)).json()
  assert.equal((await f.poll(token)).status,200)
  writeFileSync(f.accountFile,JSON.stringify(await makeAccount(login,password+'!')))
  await f.restart()
  assert.equal((await f.poll(token)).status,401)
})
