// Run both halves of the interactive command in an isolated temporary tree.
// Never call the system ssh, sudo, curl, systemctl, chown or production Relay.
import assert from 'node:assert/strict'
import {randomBytes, scryptSync} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,readFileSync,statSync,rmSync,mkdirSync,symlinkSync,existsSync,readdirSync,copyFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

if(process.platform==='win32'){
 console.log('Relay account helper uses Bash on macOS and Linux. Skipped on Windows.')
 process.exit(0)
}
const root=mkdtempSync(join(tmpdir(),'herness-test-setup-'))
const bin=join(root,'stub'),config=join(root,'config'),code=join(root,'service'),unit=join(root,'unit')
const account=join(config,'account.json'),drop=join(unit,'90-account.conf'),key=join(config,'token')
const read=file=>readFileSync(file,'utf8')
function stub(name,source){
 writeFileSync(join(bin,name),'#!/bin/bash\nset -eu\n'+source+'\n',{mode:0o700})
}
try{
 for(const dir of [bin,config,unit,join(code,'bin')])mkdirSync(dir,{recursive:true})
 writeFileSync(key,'unchanged')
 copyFileSync('relay/auth.mjs',join(code,'auth.mjs'))
 symlinkSync(process.execPath,join(code,'bin/node'))
 const script=read('scripts/relay-account.command')
   .replace('config=/etc/herness-relay','config="'+config+'"')
   .replace('unit=/etc/systemd/system/herness-relay.service.d','unit="'+unit+'"')
   .replace('code=/opt/herness-relay','code="'+code+'"')
   .replace('/run/lock/herness-relay-account.lock','"'+join(root,'lock')+'"')
   .replace('$EUID -eq 0','1 -eq 1')
   .replace('| ssh -T','| "'+join(bin,'ssh')+'" -T')
 assert.ok(!script.match(/^(config|unit|code)=\/(?:etc|opt)|\/run\/lock\/|[|] ssh /m))
 const testScript=join(root,'setup')
 writeFileSync(testScript,script,{mode:0o700})
 // Narrow PATH gives the test no fallback to the system network tools.
 for(const tool of ['cat','mktemp','chmod','cp','mv','rm','grep']){
  const path=['/usr/bin/','/bin/'].map(p=>p+tool).find(p=>existsSync(p))
  symlinkSync(path,join(bin,tool))
 }
 stub('ssh',`
 [[ $* == *"StrictHostKeyChecking=yes"* && $* == *"PreferredAuthentications=publickey"* ]]
 [[ $* == *"BatchMode=yes"* && $* == *"PasswordAuthentication=no"* ]]
 [[ $* != *MOCK_PRIVATE* && -z \${first:-} && -z \${second:-} ]]
 [[ $* == *"root@example.invalid"* || $* == *"admin@example.invalid"* ]]
 echo call >> "$FIXTURE/calls"
 exec /bin/bash -c "\${!#}"`)
 stub('sudo','[[ $1 == -n ]]; shift; exec "$@"')
 stub('flock','[[ $1 == -n ]]')
 stub('chown','[[ $1 == root:root && $2 == "$FIXTURE/config/"* ]]')
 stub('sleep','true')
 stub('systemctl',`
 echo "$1" >> "$FIXTURE/events"
 if [[ \${FAIL:-} == restart && $1 == restart && ! -f $FIXTURE/once ]]; then
   echo fail > "$FIXTURE/once"
   exit 1
 fi`)
 stub('curl','[[ $* == *"127.0.0.1:8787/v1/challenge"* && \${FAIL:-} != "challenge" ]] || exit 1\necho \'{"challenge":"ok"}\'')
 const secret='MOCK_PRIVATE /$& '+randomBytes(16).toString('hex')
 function run({host='example.invalid',login='operator',pw=secret,again=pw,confirm='y',fail='',expected=0}={}){
  const result=spawnSync('/bin/bash',[testScript],{
   env:{PATH:bin,FIXTURE:root,FAIL:fail},encoding:'utf8',timeout:12000,
   input:[host,login,pw,again,confirm,''].join('\n')
  })
  assert.ok(!(result.stdout+result.stderr).includes('MOCK_PRIVATE'))
  assert.equal(result.status,expected,result.stdout+result.stderr)
  assert.equal(read(key),'unchanged')
  assert.ok(!readdirSync(config).some(s=>s.startsWith('.account.')))
  assert.ok(!readdirSync(unit).some(s=>s.startsWith('.account.')))
 }
 run({confirm:'n'})
 run({host:'-bad',expected:1})
 run({login:'wrong login',expected:1})
 run({again:'mismatch',expected:1})
 assert.ok(!existsSync(join(root,'calls')))
 run({pw:'short',expected:1})
 assert.ok(!existsSync(account)&&!existsSync(drop))
 run({fail:'challenge',expected:1})
 assert.ok(!existsSync(account)&&!existsSync(drop))
 run()
 const before=read(account),backup=read(drop)
 const a=JSON.parse(before)
 assert.equal(a.login,'operator')
 assert.equal(a.hash,scryptSync(secret,a.salt,32,{N:32768,r:8,p:3,maxmem:64*1024*1024}).toString('hex'))
 assert.equal(statSync(account).mode&0o777,0o600)
 assert.ok(!before.includes(secret))
 assert.match(backup,/LoadCredential=HERNESS_ACCOUNT:\/etc\/herness-relay\/account\.json/)
 assert.match(backup,/Environment=HERNESS_ACCOUNT=%d\/HERNESS_ACCOUNT/)
 run({login:'new',fail:'restart',expected:1})
 assert.equal(read(account),before)
 assert.equal(read(drop),backup)
 assert.match(read(join(root,'events')),/restart\ndaemon-reload\nrestart\nis-active\n$/)
 run({host:'admin@example.invalid',login:'new'})
 assert.equal(JSON.parse(read(account)).login,'new')
 assert.notEqual(a.salt,JSON.parse(read(account)).salt)
 console.log('Relay account setup passed with local stubs, real auth.mjs, session rotation input and rollback.')
}finally{
 rmSync(root,{recursive:true,force:true})
}
