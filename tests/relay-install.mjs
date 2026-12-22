// Execute bash -s against an isolated Linux layout. Only inert file tools
// are available. No host package manager, Docker daemon or network is used.
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {randomBytes} from 'node:crypto'
import {runInNewContext} from 'node:vm'
import {EventEmitter} from 'node:events'

const relay=fileURLToPath(new URL('../relay',import.meta.url))
const read=path=>readFileSync(path,'utf8')
const check=read(join(relay,'install/check.sh'))
 .replace("readonly hn_root=''","readonly hn_root=\"$TEST_ROOT\"")
 .replace('PATH=/usr/sbin:/usr/bin:/sbin:/bin','PATH="$TEST_BIN"')
assert(check.includes('readonly hn_root="$TEST_ROOT"')&&check.includes('PATH="$TEST_BIN"'))
const install=read(join(relay,'install/install.sh'))
const token=randomBytes(32).toString('base64url')
const scratch=mkdtempSync(join(tmpdir(),'herness-install-'))
const files=['server.mjs','auth.mjs','events.mjs','package.json','package-lock.json','nginx-ip.conf.example','LICENSE']
const source=join(scratch,'source')
mkdirSync(source)
for(const name of files)copyFileSync(join(relay,name==='LICENSE'?'..':'.',name),join(source,name))
const archive=names=>execFileSync('/usr/bin/tar',['-cf','-',...names],{cwd:source,env:{COPYFILE_DISABLE:'1',LC_ALL:'C'}}).toString('base64')
const payload=archive(files)
const extra=archive([...files,'LICENSE'])
rmSync(join(source,'LICENSE'))
symlinkSync('server.mjs',join(source,'LICENSE'))
const linked=archive(files)

const mock=`#!/bin/bash
set -eu
name=\${0##*/}
echo "$name $*" >> "$TEST_ROOT/log"
if [[ -n \${hn_token+x} || -n \${hn_payload+x} ]]; then echo exported >> "$TEST_ROOT/log"; exit 1; fi
case "$name" in
 id) if [[ $FAIL == root ]]; then echo 1001; else echo 0; fi ;;
 flock) [[ $FAIL != busy ]] ;;
 chown|sleep) : ;;
 apt-get)
    [[ $DEBIAN_FRONTEND == noninteractive && $FAIL != apt ]] || exit 1
    if [[ $1 == install && $4 == docker-cli ]]; then /bin/ln -s "$TEST_BIN/mock" "$TEST_BIN/docker"; fi ;;
 systemctl)
    if [[ $1 == list-unit-files && $FAIL == service ]]; then echo herness-relay.service; fi
    if [[ $1 == enable && $3 == herness-relay-renew.timer && $FAIL == timer ]]; then exit 1; fi ;;
 docker)
    case "$1" in
      container) if [[ $FAIL == container ]]; then echo herness-relay-nginx; fi ;;
      image) if [[ $2 == ls && $FAIL == image ]]; then echo herness-relay; fi ;;
      pull) [[ $FAIL != docker ]] ;;
      build) [[ $FAIL != build ]] ;;
      run)
        [[ $FAIL != tls ]] || exit 1
        dir="$TEST_ROOT/etc/herness-relay/acme/live/$MOCK_HOST"
        if [[ "$*" == *certonly* ]]; then
           mkdir -p "$dir"
           echo certificate > "$dir/fullchain.pem"
           echo key > "$dir/privkey.pem"
        elif [[ $FAIL == rotate ]]; then echo replacement > "$dir/fullchain.pem"; fi ;;
      create) if [[ $3 == herness-relay ]]; then echo backend-123; else echo proxy-456; fi ;;
      start) if [[ $2 == proxy-456 && $FAIL == start ]]; then exit 1; fi ;;
      exec)
         if [[ $3 == node && ( $FAIL == verify || $FAIL == rollback ) ]]; then exit 1; fi
         if [[ $3 == node && $FAIL == race ]]; then echo original > "$TEST_ROOT/etc/systemd/system/herness-relay-renew.timer"; fi
         if [[ $4 == -s && $FAIL == reload ]]; then exit 1; fi ;;
      rm) [[ $FAIL != rollback ]] ;;
    esac ;;
esac
`
function fixture(fail='',withDocker=true){
 const root=mkdtempSync(join(scratch,'server-')),bin=join(root,'bin')
 for(const d of ['bin','etc/systemd/system','run/systemd/system','opt','proc/net'])mkdirSync(join(root,d),{recursive:true})
 writeFileSync(join(root,'etc/os-release'),'ID="debian"\n')
 writeFileSync(join(root,'proc/net/tcp'),'header\n')
 writeFileSync(join(root,'log'),'')
 for(const name of ['awk','base64','cat','chmod','dd','mkdir','rm','sort','tar','sha256sum']){
  const exe=['/usr/bin','/bin','/sbin'].map(dir=>join(dir,name)).find(existsSync)
  assert(exe,'missing '+name)
  symlinkSync(exe,join(bin,name))
 }
 writeFileSync(join(bin,'mock'),mock,{mode:0o700})
 for(const name of ['id','flock','chown','sleep','apt-get','systemctl',...(withDocker?['docker']:[])])symlinkSync('mock',join(bin,name))
 const etc=join(root,'etc/herness-relay'),src=join(root,'opt/herness-relay')
 function shell(input,host,failure=fail){
  const env={PATH:bin,TEST_BIN:bin,TEST_ROOT:root,MOCK_HOST:host,FAIL:failure}
  const out=spawnSync('/bin/bash',['--noprofile','--norc','-s'],{input,encoding:'utf8',env,cwd:root,timeout:12000})
  if(out.error&&!(out.error.code==='EPIPE'&&out.stdout?.startsWith('HN:error:')))throw out.error
  assert(!out.stdout.includes(token)&&!out.stderr.includes(token))
  assert.equal(out.stderr,'')
  assert(!read(join(root,'log')).includes(token))
  assert(!read(join(root,'log')).includes('exported'))
  return out
 }
 function run({host='relay.example.org',only=false,body=payload,key=token,version='0.7.8'}={}){
  const input="set +x +v +a\nhn_host='"+host+"'\nhn_version='"+version+"'\n"+check+'\n'+
    (only?'':"hn_token='"+key+"'\nhn_payload='"+body+"'\n"+install)
  return shell(input,host)
 }
 return {root,src,etc,run,shell,log:()=>read(join(root,'log'))}
}
function failed(result,code){
 assert.notEqual(result.status,0,code+' '+result.stdout)
 assert.equal(result.stdout.trim().split('\n').at(-1),'HN:error:'+code)
}
// Exercise all three probe checks with in-memory transports and no imports.
async function probe(source,host,denied=401,authorized=200,frame='{"type":"ready"}'){
 const requests=[],codes=[]
 function request(url,options,respond){
  requests.push({url,options})
  const req=new EventEmitter()
  req.end=body=>{
   assert.equal(JSON.parse(body).after,0)
   const res=new EventEmitter()
   res.statusCode=options.headers.Authorization?authorized:denied
   res.resume=()=>{}
   respond(res);res.emit('end')
  }
  return req
 }
 class WebSocket extends EventEmitter{
  constructor(url,options){
   super()
   requests.push({url,options})
   queueMicrotask(()=>this.emit('message',frame))
  }
  terminate(){}
 }
 const script=source.replace(/^import .*$/gm,'')
 await runInNewContext('(async()=>{'+script+'})()',{
  process:{argv:['node','probe',host],exit:code=>codes.push(code)},
  readFileSync:()=>token,isIP:name=>name==='8.8.8.8',setTimeout:()=>({unref(){}}),
  checkServerIdentity:name=>name,request,WebSocket
 },{timeout:1000})
 assert.equal(requests[0].options.headers.Authorization,undefined)
 for(const {url,options} of requests){
  assert.match(url,/^(https|wss):\/\/127\.0\.0\.1\/v1\/(poll|events)$/)
  assert.equal(options.checkServerIdentity(),host)
  assert.notEqual(options.rejectUnauthorized,false)
 }
 return codes[0]
}
try{
 const ok=fixture()
 assert.equal(ok.run({only:true}).stdout,'HN:ready\n')
 assert(!existsSync(ok.etc)&&!existsSync(ok.src))
 for(const host of ['127.0.0.1','10.1.2.3','192.0.2.1','8.08.8.8','256.0.0.1','1.2.3','host.invalid','bad..name.net','x;id','-bad.net','a.b/ok']){
  failed(ok.run({only:true,host}),'host')
 }
 failed(ok.run({version:'0.7.8;bad',only:true}),'host')
 failed(ok.run({key:'short'}),'payload')
 for(const body of ['bad',extra,linked])failed(ok.run({body}),'payload')
 assert(!existsSync(ok.etc)&&!existsSync(ok.src))
 for(const stage of ['root','service','container','image','busy','apt','docker','build','tls','start','verify','timer','rollback','race']){
  const f=fixture(stage,stage!=='apt')
  const code={service:'existing',container:'existing',image:'existing',apt:'docker',timer:'start',race:'start'}[stage]||stage
  failed(f.run({only:['existing','root'].includes(code)}),code)
  if(stage!=='rollback')assert(!existsSync(f.etc)&&!existsSync(f.src),stage)
  if(['start','verify','timer'].includes(stage)){
   assert.match(f.log(),/docker rm -f proxy-456/)
   assert.match(f.log(),/docker rm -f backend-123/)
  }
  const timer=join(f.root,'etc/systemd/system/herness-relay-renew.timer')
  if(stage==='race')assert.equal(read(timer),'original\n')
  else assert(!existsSync(timer))
 }
 for(const path of ['etc/herness-relay','opt/herness-relay','var/lib/herness-relay']){
  const f=fixture()
  mkdirSync(join(f.root,path),{recursive:true})
  const original=join(f.root,path,'keep')
  writeFileSync(original,'original')
  failed(f.run({only:true}),'existing')
  assert.equal(read(original),'original')
  assert(!f.log().includes('docker create'))
 }
 const pre=fixture()
 writeFileSync(join(pre.root,'etc/os-release'),'ID=other')
 failed(pre.run({only:true}),'os')
 writeFileSync(join(pre.root,'etc/os-release'),'ID=ubuntu')
 for(const port of ['0050','01BB','2253']){
  writeFileSync(join(pre.root,'proc/net/tcp6'),'1: 00000000:'+port+' 00000000:0000 0A\n')
  failed(pre.run({only:true}),'ports')
 }
 rmSync(join(pre.root,'run/systemd/system'),{recursive:true})
 failed(pre.run({only:true}),'systemd')
 for(const host of ['8.8.8.8','relay.example.org']){
  const f=fixture('',host!=='8.8.8.8')
  if(host!=='8.8.8.8')writeFileSync(join(f.root,'proc/net/if_inet6'),'ipv6')
  const result=f.run({host})
  assert.equal(result.stdout,'HN:ready\nHN:docker\nHN:build\nHN:tls\nHN:start\nHN:done\n',f.log())
  assert.equal(result.status,0)
  assert.equal(read(join(f.etc,'token')).trim(),token)
  assert.equal(statSync(f.etc).mode&0o777,0o700)
  assert.equal(statSync(join(f.etc,'token')).mode&0o777,0o440)
  assert(f.log().includes(host==='8.8.8.8'?'--preferred-profile shortlived --ip-address '+host:'-d '+host))
  if(host==='8.8.8.8')assert.match(f.log(),/apt-get install .*docker.io/)
  assert.match(f.log(),/CREDENTIALS_DIRECTORY=\/run\/credentials/)
  assert.match(f.log(),/HERNESS_TOKEN,readonly/)
  assert(!f.log().includes('docker.sock'))
  assert.match(read(join(f.src,'Dockerfile')),/npm ci --omit=dev --ignore-scripts/)
  const conf=read(join(f.etc,'nginx.conf'))
  assert(conf.includes('server_name '+host+';')&&conf.includes('/v1/events')&&!conf.includes('listen 80')&&!conf.includes('192.0.2.1'))
  assert.equal(conf.includes('listen [::]:443'),host!=='8.8.8.8')
  execFileSync(process.execPath,['--check',join(f.src,'probe.mjs')])
  const js=read(join(f.src,'probe.mjs'))
  assert.equal(await probe(js,host),0)
  assert.equal(await probe(js,host,200),1)
  assert.equal(await probe(js,host,401,500),1)
  assert.equal(await probe(js,host,401,200,'{}'),1)
  const renew=read(join(f.src,'renew'))
  assert.equal(f.shell(renew,host).status,0)
  assert(!f.log().includes('nginx -s reload'))
  assert.equal(f.shell(renew,host,'rotate').status,0)
  assert.equal(f.shell(renew,host).status,0)
  assert.equal(f.log().split('nginx -s reload').length-1,1)
  const previous=read(join(f.etc,'served.sha256'))
  writeFileSync(join(f.etc,'acme/live',host,'fullchain.pem'),'rotated again')
  assert.notEqual(f.shell(renew,host,'reload').status,0)
  assert.equal(read(join(f.etc,'served.sha256')),previous)
  assert.equal(f.shell(renew,host).status,0)
  assert.notEqual(read(join(f.etc,'served.sha256')),previous)
  failed(f.run({only:true}),'existing')
  assert.equal(read(join(f.etc,'token')).trim(),token)
 }
 console.log('Relay installer passed · isolated preflight, IP and domain, rotation, rollback, private token and repeat runs')
}finally{rmSync(scratch,{recursive:true,force:true})}
