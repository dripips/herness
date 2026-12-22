// Optional, single-operator login. Account authentication grants mailbox transport
// only. Device keys, approval and folder grants remain in the clients.
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'

const KDF = promisify(scrypt)
const digest = data => createHash('sha256').update(data).digest('hex')
const equal = (a,b) => a.length===b.length && timingSafeEqual(a,b)
const derive = (password,salt) => KDF(password,salt,32,{N:32768,r:8,p:3,maxmem:64*1024*1024})
const minute=60000, lifetime=30*24*60*minute
const loginName = name => typeof name==='string' && /^[a-zA-Z0-9._-]{1,64}$/.test(name)
const random = () => randomBytes(32).toString('base64url')

export async function makeAccount(login,password){
  if(!loginName(login) || typeof password!=='string' || [...password].length<15 ||
     Buffer.byteLength(password)>1024 || /[\0\r\n]/.test(password)){
    throw Error('Нужны логин из 1–64 букв A–Z, цифр, точек, дефисов или подчёркиваний и пароль от 15 символов до 1024 байт.')
  }
  const salt=random()
  return {version:1,login,salt,hash:(await derive(password,salt)).toString('hex')}
}

function readAccount(path){
  const a=JSON.parse(readFileSync(path,'utf8'))
  if(a?.version!==1||!loginName(a.login)||!/^[a-zA-Z0-9_-]{43}$/.test(a.salt)||!/^[0-9a-f]{64}$/.test(a.hash)){
    throw Error('Проверь файл учётной записи.')
  }
  return a
}

export function createAuth({token,accountFile,trustProxy=false,clock=Date.now,dbPath}){
  const expected=token && Buffer.from('Bearer '+token)
  const legacy=header=>!!expected&&equal(expected,Buffer.from(header||''))
  if(!accountFile)return {valid:legacy,handle:()=>false,close(){}}
  const a=readAccount(accountFile)
  const db=new DatabaseSync(dbPath===':memory:' ? dbPath : dbPath+'.auth')
  db.exec(`CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, expires INTEGER NOT NULL, account TEXT NOT NULL);
           CREATE TABLE IF NOT EXISTS attempts(ip TEXT PRIMARY KEY, failures INTEGER NOT NULL, until INTEGER NOT NULL);`)
  const owner=digest(JSON.stringify([a.login,a.salt,a.hash]))
  const session=db.prepare('SELECT 1 FROM sessions WHERE id=? AND expires>? AND account=?')
  const failures=db.prepare('SELECT failures,until FROM attempts WHERE ip=? AND until>?')
  const penalize=db.prepare('INSERT OR REPLACE INTO attempts VALUES(?,?,?)')
  const grant=db.prepare('INSERT INTO sessions VALUES(?,?,?)')
  const clear=db.prepare('DELETE FROM attempts WHERE ip=?')
  const sweep=()=>{
    db.prepare('DELETE FROM attempts WHERE until<=?').run(clock())
    db.prepare('DELETE FROM sessions WHERE expires<=? OR account!=?').run(clock(),owner)
  }
  sweep()
  const key=randomBytes(32), issued=new Map(), checking=new Set()
  const signature=(ip,nonce)=>createHmac('sha256',key).update(JSON.stringify([ip,nonce])).digest('base64url')
  let closed=false
  const valid=header=>!closed&&(legacy(header)||
    (typeof header==='string'&&/^Bearer [\w-]{43}$/.test(header)&&!!session.get(digest(header.slice(7)),clock(),owner)))

  async function run(req,res){
    function reply(status,body={error:status},wait=0){
      if(res.destroyed||res.writableEnded)return
      if(!req.complete)res.setHeader('Connection','close')
      if(wait)res.setHeader('Retry-After',Math.ceil(wait/1000))
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'})
      res.end(JSON.stringify(body))
    }
    try{
      if(req.method!=='POST')return reply(405)
      if(req.headers.origin||req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')return reply(415)
      let ip=req.socket.remoteAddress
      if(trustProxy && (ip==='127.0.0.1'||ip==='::1'||ip==='::ffff:127.0.0.1')){
        ip=req.headers['x-real-ip']
      }
      if(typeof ip!=='string'||!isIP(ip))return reply(400)
      if(Number(req.headers['content-length'])>4096)return reply(413)
      let total=0
      const chunks=[]
      for await(const part of req){
        total+=part.length
        if(total>4096)return reply(413)
        chunks.push(part)
      }
      let data
      try{data=JSON.parse(Buffer.concat(chunks).toString())}catch{return reply(400)}
      if(!data||typeof data!=='object'||Array.isArray(data))return reply(400)
      if(closed)return reply(503)
      const now=clock(), last=failures.get(ip,now)
      if(last?.failures>=5)return reply(429,undefined,last.until-now)
      if(req.url==='/v1/challenge'){
        let active=0
        for(const [id,item] of issued){
          if(item.until<=now)issued.delete(id)
          else if(item.ip===ip)active++
        }
        if(active>=12||issued.size>=1024)return reply(429,undefined,minute)
        const nonce=random()
        issued.set(nonce,{ip,until:now+minute})
        return reply(200,{challenge:nonce+'.'+signature(ip,nonce)})
      }
      if(checking.has(ip)||checking.size>=2)return reply(429,undefined,1000)
      function deny(){
        const count=(last?.failures||0)+1
        penalize.run(ip,count,count>=5?clock()+15*minute:last?.until||clock()+10*minute)
        // Fixed format for the optional Fail2ban journal filter. No account data.
        console.warn('Herness login rejected from '+ip)
        return reply(count>=5?429:401,undefined,count>=5?15*minute:0)
      }
      const {challenge,login,password}=data
      if(typeof challenge!=='string'||!/^[\w-]{43}\.[\w-]{43}$/.test(challenge))return deny()
      const [nonce,mac]=challenge.split('.'), entry=issued.get(nonce)
      if(!entry||entry.until<=now||entry.ip!==ip||!equal(Buffer.from(mac),Buffer.from(signature(ip,nonce))))return deny()
      issued.delete(nonce)
      if(!loginName(login)||typeof password!=='string'||Buffer.byteLength(password)>1024)return deny()
      checking.add(ip)
      try{
        const candidate=await derive(password,a.salt)
        if(closed)return reply(503)
        const pass=equal(candidate,Buffer.from(a.hash,'hex'))
        candidate.fill(0)
        if(!pass||login!==a.login)return deny()
        clear.run(ip)
        sweep()
        const token=random(), expires=clock()+lifetime
        grant.run(digest(token),expires,owner)
        return reply(200,{token,expires})
      }finally{checking.delete(ip)}
    }catch{reply(503)}
  }
  const timer=setInterval(()=>{try{sweep()}catch{console.error("Ошибка очистки сессий Relay.")}},minute).unref()
  return {
    valid(header){try{return valid(header)}catch{return false}},
    handle(req,res){
      if(req.url!=='/v1/login'&&req.url!=='/v1/challenge')return false
      void run(req,res)
      return true
    },
    close(){if(!closed){closed=true;clearInterval(timer);db.close();key.fill(0);issued.clear()}}
  }
}

// Supply a password on stdin, never as a command argument or environment variable.
if(import.meta.main){
  try{
    if(process.argv.length!==4||process.stdin.isTTY)throw Error('Передай пароль через stdin. node auth.mjs ЛОГИН НОВЫЙ_ФАЙЛ')
    const password=readFileSync(0,'utf8').replace(/\r?\n$/,'')
    const account=await makeAccount(process.argv[2],password)
    writeFileSync(process.argv[3],JSON.stringify(account)+'\n',{mode:0o600,flag:'wx'})
  }catch(e){console.error(e.code?'Не удалось создать новый файл учётной записи.':e.message);process.exitCode=1}
}
