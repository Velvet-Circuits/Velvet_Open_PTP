import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPasswordAuth} from '../admin-auth.mjs';
import {inspectPtp,updatePtp,makeNtpSources,parseManagedNtp} from '../admin-model.mjs';
import {createAdminManager} from '../admin-manager.mjs';
import {createBroker} from '../admin-broker.mjs';
import {createMonitorServer} from '../server.mjs';
import {discoverInterfaces} from '../monitor.mjs';

const config='[global]\ndomainNumber 10\npriority1 128 # preserve\nclockClass 248\n[eth0]\nserverOnly 1\n';
const path='/etc/linuxptp/grandmaster.conf',ntpPath='/etc/chrony/sources.d/velvet-open-ptp.sources';
function fixture(){
  const files=new Map([[path,{text:config,mode:0o644}],['/etc/chrony/chrony.conf',{text:'sourcedir /etc/chrony/sources.d\n',mode:0o644}]]),writes=[],commands=[];
  let failures=0;
  const manager=createAdminManager({settings:{configPath:path,service:'ptp-grandmaster.service'},read:async(p,optional)=>{if(files.has(p))return files.get(p);if(optional)return{text:null,mode:0o644};throw Error('missing');},replace:async(p,text,mode)=>{writes.push([p,text]);if(text===null)files.delete(p);else files.set(p,{text,mode});},checkDir:async()=>{},delay:async()=>{},command:async(file,args)=>{commands.push([file,args]);if(args[0]==='restart'&&failures>0){failures--;return{ok:false,stdout:''};}const p=inspectPtp(files.get(path).text).values;return{ok:true,stdout:file.endsWith('/pmc')?`aabbcc.fffe.ddeeff-0 seq 0 RESPONSE MANAGEMENT DEFAULT_DATA_SET\n priority1 ${p.priority1}\n priority2 ${p.priority2}\naabbcc.fffe.ddeeff-1 seq 1 RESPONSE MANAGEMENT PORT_DATA_SET\n portState MASTER\n logSyncInterval ${p.logSyncInterval}\n logAnnounceInterval ${p.logAnnounceInterval}\n logMinDelayReqInterval ${p.logMinDelayReqInterval}\n`:file.endsWith('/chronyc')?'200 OK\n':''};}});
  return{manager,files,writes,commands,fail:()=>{failures++;}};
}
test('allowlisted PTP updates preserve non-managed settings, comments and ports',()=>{
  const updated=updatePtp(config,{priority1:100,logSyncInterval:-1});assert.match(updated,/priority1 100 # preserve/);assert.match(updated,/logSyncInterval -1/);assert.match(updated,/domainNumber 10/);assert.match(updated,/\[eth0\]\nserverOnly 1/);
  assert.equal(updatePtp(config,{priority1:128}),config);assert.throws(()=>updatePtp(config,{domainNumber:11}));assert.throws(()=>updatePtp(config,{priority1:256}));assert.throws(()=>updatePtp(config,{priority1:'100\nclockClass 6'}));assert.equal(inspectPtp(config+'logSyncInterval 1\n').editable.logSyncInterval,false);assert.equal(inspectPtp(config.replace('priority1 128','# note\npriority1 128\npriority1 127')).editable.priority1,false);
});
test('managed NTP parser rejects arbitrary directives and multiple preferred servers',()=>{
  const rows=[{host:'192.0.2.1',prefer:true},{host:'time.example.org',prefer:false}];assert.deepEqual(parseManagedNtp(makeNtpSources(rows)),rows);assert.throws(()=>makeNtpSources([{host:'a\ninclude /tmp/file',prefer:false}]));assert.throws(()=>makeNtpSources([{host:'a',prefer:true},{host:'b',prefer:true}]));assert.throws(()=>parseManagedNtp('server external.example.org\n'));
});
test('preview is read-only, apply requires fresh revision and explicit confirmation, rollback restores previous files',async()=>{
  const f=fixture(),state=await f.manager.status();const body={revision:state.revision,ptp:{priority1:100},ntp:[{host:'192.0.2.1',prefer:true}]};const plan=await f.manager.preview(body);assert.equal(plan.ptpRestart,true);assert.equal(plan.ntpReload,true);assert.equal(f.writes.length,0);assert.equal(f.commands.length,0);
  await assert.rejects(f.manager.apply(body),/confirmation/);await assert.rejects(f.manager.apply({...body,revision:'old',confirm:true}),/changed/);assert.equal(f.writes.length,0);
  await f.manager.apply({...body,confirm:true});const next=await f.manager.status();assert.equal(next.ptp.priority1,100);assert.equal(next.rollbackAvailable,true);assert.match(f.files.get(ntpPath).text,/192.0.2.1/);assert.ok(f.commands.some(c=>c[1][0]==='restart'));assert.ok(f.commands.some(c=>c[1][0]==='reload'));
  await f.manager.rollback({confirm:true,revision:next.revision});assert.equal(f.files.get(path).text,config);assert.equal(f.files.has(ntpPath),false);
});
test('failed restart restores prior PTP configuration; no NTP edit is performed',async()=>{
  const f=fixture(),state=await f.manager.status();f.fail();await assert.rejects(f.manager.apply({revision:state.revision,ptp:{priority1:99},ntp:[{host:'192.0.2.1',prefer:false}],confirm:true}),/Previous configuration restored/);assert.equal(f.files.get(path).text,config);assert.equal(f.files.has(ntpPath),false);assert.equal(f.commands.filter(c=>c[1][0]==='restart').length,2);
});
test('invalid service names and actions are rejected and no arbitrary command is executed',async()=>{
  const f=fixture();await assert.rejects(f.manager.service({action:'restart',unit:'ssh.service',confirm:true}));await assert.rejects(f.manager.service({action:'enable',confirm:true}));assert.equal(f.commands.length,0);await f.manager.service({action:'restart',confirm:true});assert.deepEqual(f.commands[0],['/usr/bin/systemctl',['restart','ptp-grandmaster.service']]);
});
test('start and stop both require explicit confirmation and affect only the selected clock unit',async()=>{
  const f=fixture();
  for(const action of ['start','stop'])await assert.rejects(f.manager.service({action,confirm:false}));
  assert.equal(f.commands.length,0);
  for(const action of ['stop','start'])assert.equal((await f.manager.service({action,confirm:true})).ok,true);
  assert.deepEqual(f.commands,[['/usr/bin/systemctl',['stop','ptp-grandmaster.service']],['/usr/bin/systemctl',['start','ptp-grandmaster.service']]]);
  assert.equal(f.writes.length,0);
});
test('network scan limits interface names and identifies hardware capabilities',async()=>{
  const result=await discoverInterfaces(async()=>({ok:true,stdout:'hardware-transmit\nhardware-receive\nhardware-raw-clock\nPTP Hardware Clock: 2'}),{readdir:async()=>['lo','eth1','bad/name'],readFile:async()=> 'up\n'});assert.deepEqual(result,[{name:'eth1',link:'up',available:true,phcDevice:'/dev/ptp2',hardwareTimestamping:true}]);
});
const password='Velvet-test-password-only';
const headers={'Content-Type':'application/json'};
const post=(url,body,more={})=>fetch(url,{method:'POST',headers:{...headers,...more},body:JSON.stringify(body)});
async function listen(server,t){server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));return `http://127.0.0.1:${server.address().port}`;}
async function tempAuth(t,options={}){
  const dir=await mkdtemp(join(tmpdir(),'velvet-auth-')),file=join(dir,'password.json');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return {file,auth:createPasswordAuth({file,...options})};
}
test('password setup, storage, login, rate limit, expiry and reset',async t=>{
  let time=0;const {auth,file}=await tempAuth(t,{now:()=>time,idleMs:1000,lifetimeMs:3000});
  assert.deepEqual(await auth.status(),{setupRequired:true,authenticated:false});
  assert.equal((await auth.authenticate('login',{password})).code,409);
  assert.equal((await auth.authenticate('setup',{password,confirmPassword:'wrong'})).code,400);
  const first=await auth.authenticate('setup',{password,confirmPassword:password});
  assert.equal(first.code,200);assert.equal(auth.authenticated(first.data.session),true);
  const saved=await readFile(file,'utf8');assert.ok(!saved.includes(password));assert.match(JSON.parse(saved).hash,/^[a-f0-9]{64}$/);assert.match(JSON.parse(saved).salt,/^[a-f0-9]{64}$/);
  if(process.platform!=='win32')assert.equal((await stat(file)).mode&0o777,0o600);
  assert.equal((await auth.authenticate('setup',{password:'replacement-password',confirmPassword:'replacement-password'})).code,409);
  time=1001;assert.equal(auth.authenticated(first.data.session),false);
  for(let n=0;n<5;n++)assert.equal((await auth.authenticate('login',{password:'short'})).code,401);
  assert.equal((await auth.authenticate('login',{password})).code,429);
  time+=60001;const login=await auth.authenticate('login',{password});assert.equal(login.code,200);
  assert.equal(auth.authenticated(login.data.session),true);
  // A new broker preserves only the hash, never its old sessions.
  const restarted=createPasswordAuth({file,now:()=>time});
  assert.deepEqual(await restarted.status(login.data.session),{setupRequired:false,authenticated:false});
  assert.equal((await restarted.authenticate('login',{password:'wrong-long-password'})).code,401);
  const again=await restarted.authenticate('login',{password});assert.equal(again.code,200);
  restarted.logout(again.data.session);assert.equal(restarted.authenticated(again.data.session),false);
  await rm(file);const reset=createPasswordAuth({file});assert.equal((await reset.status()).setupRequired,true);
});
test('broker rejects old static tokens and unauthenticated operations; only delegates allowlisted actions',async t=>{
  const {auth}=await tempAuth(t);let called=0;
  const b=createBroker({auth,manager:{status:async()=>({ok:true}),apply:async()=>{called++;return{ok:true};}}});const url=await listen(b,t);
  assert.equal((await fetch(url+'/config')).status,401);
  assert.equal((await fetch(url+'/config',{headers:{Authorization:'Bearer '+'a'.repeat(64)}})).status,401);
  const result=await (await post(url+'/auth/setup',{password,confirmPassword:password})).json();
  const authorization={Authorization:`Bearer ${result.session}`};
  assert.equal((await fetch(url+'/config',{headers:authorization})).status,200);
  assert.equal((await post(url+'/exec',{},authorization)).status,404);
  assert.equal(called,0);
  assert.equal((await fetch(url+'/apply',{method:'POST',headers:{...authorization,'Content-Type':'text/plain'},body:'{}'})).status,400);
  assert.equal((await post(url+'/apply',{},authorization)).status,200);assert.equal(called,1);
  assert.equal((await post(url+'/auth/logout',{},authorization)).status,200);
  assert.equal((await fetch(url+'/config',{headers:authorization})).status,401);
});
test('dashboard end-to-end cookie authentication; monitoring stays public and writes remain local, same-origin and allowlisted',async t=>{
  const {auth}=await tempAuth(t),unit='velvet-ptp-grandmaster.service',calls=[];
  const broker=await listen(createBroker({auth,manager:{status:async()=>({unit}),service:async body=>{calls.push(body);return{ok:true};}}}),t);
  const adminProxy=async(method,path,authorization,body)=>{
    const res=await fetch(broker+path,{method,headers:{...(authorization?{Authorization:authorization}:{}),...(body===undefined?{}:headers)},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return{code:res.status,data:await res.json()};
  };
  const server=createMonitorServer({settings:{service:unit},adminEnabled:true,adminProxy,collectFn:async()=>({timestamp:new Date().toISOString(),services:[{id:unit,active:'inactive'}]}),intervalMs:60000});
  const url=await listen(server,t),base=url+'/api/admin';
  const html=await(await fetch(url+'/')).text();assert.match(html,/id="admin-password"/);assert.match(html,/data-service="start" disabled/);assert.match(html,/data-service="stop" disabled/);
  assert.equal((await fetch(url+'/api/status')).status,200);
  assert.equal((await fetch(url+'/api/status',{method:'POST'})).status,405);
  assert.equal((await fetch(url+'/admin-auth.mjs')).status,404);
  assert.equal((await (await fetch(base+'/info')).json()).setupRequired,true);
  assert.equal((await post(base+'/auth/setup',{password,confirmPassword:password},{Origin:'https://other.invalid'})).status,403);
  assert.equal((await post(base+'/auth/setup',{password,confirmPassword:password},{'Sec-Fetch-Site':'cross-site'})).status,403);
  const setup=await post(base+'/auth/setup',{password,confirmPassword:password});
  assert.equal(setup.status,200);assert.deepEqual(await setup.json(),{authenticated:true});
  const setCookie=setup.headers.get('set-cookie');assert.match(setCookie,/HttpOnly/);assert.match(setCookie,/SameSite=Strict/);assert.match(setCookie,/Path=\/api\/admin/);assert.ok(!setCookie.includes(password));
  const cookie={Cookie:setCookie.split(';')[0]},body={action:'stop',confirm:true};
  assert.equal((await fetch(base+'/config')).status,401);
  assert.equal((await fetch(base+'/config',{headers:{Authorization:'Bearer '+'a'.repeat(64)}})).status,401);
  assert.equal((await post(base+'/service',body)).status,401);
  assert.equal((await post(base+'/service',body,{...cookie,Origin:'https://other.invalid'})).status,403);
  assert.equal((await post(base+'/exec',{},cookie)).status,404);
  assert.equal(calls.length,0);
  assert.equal((await fetch(base+'/config',{headers:cookie})).status,200);
  assert.equal((await(await fetch(base+'/info',{headers:cookie})).json()).authenticated,true);
  assert.equal((await post(base+'/service',body,cookie)).status,200);assert.deepEqual(calls,[body]);
  const logout=await post(base+'/auth/logout',{},cookie);assert.equal(logout.status,200);assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
  assert.equal((await fetch(base+'/config',{headers:cookie})).status,401);
  const login=await post(base+'/auth/login',{password});assert.equal(login.status,200);
  const readonly=createMonitorServer({adminEnabled:false,collectFn:async()=>({timestamp:new Date().toISOString()}),intervalMs:60000});
  const other=await listen(readonly,t);
  assert.equal((await post(other+'/api/admin/auth/setup',{password,confirmPassword:password})).status,403);
  assert.equal((await fetch(other+'/api/status')).status,200);
});
