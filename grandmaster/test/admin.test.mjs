import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {inspectPtp,updatePtp,makeNtpSources,parseManagedNtp,validToken} from '../admin-model.mjs';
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
const token='a'.repeat(64),auth={Authorization:`Bearer ${token}`};
async function listen(server,t){server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));return `http://127.0.0.1:${server.address().port}`;}
test('broker requires token, rejects unexpected endpoints, and only delegates allowlisted operations',async t=>{
  let called=0;const b=createBroker({token,manager:{status:async()=>({ok:true}),apply:async()=>{called++;return{ok:true};}}});const url=await listen(b,t);assert.equal(validToken(token,'b'.repeat(64)),false);assert.equal((await fetch(url+'/config')).status,401);assert.equal((await fetch(url+'/config',{headers:auth})).status,200);assert.equal((await fetch(url+'/exec',{method:'POST',headers:auth})).status,404);assert.equal(called,0);assert.equal((await fetch(url+'/apply',{method:'POST',headers:{...auth,'Content-Type':'text/plain'},body:'{}'})).status,400);assert.equal(called,0);assert.equal((await fetch(url+'/apply',{method:'POST',headers:{...auth,'Content-Type':'application/json'},body:'{}'})).status,200);assert.equal(called,1);
});
test('dashboard management is opt-in, authenticated, same-origin and does not change read-only monitoring API',async t=>{
  let calls=0;const server=createMonitorServer({adminEnabled:true,adminProxy:async()=>{calls++;return{code:200,data:{ok:true}};},collectFn:async()=>({timestamp:new Date().toISOString()}),intervalMs:60000});const url=await listen(server,t);
  assert.equal((await fetch(url+'/api/admin/config')).status,401);assert.equal((await fetch(url+'/api/admin/config',{headers:{...auth,Origin:'https://other.invalid'}})).status,403);assert.equal((await fetch(url+'/api/admin/exec',{method:'POST',headers:auth})).status,404);assert.equal(calls,0);assert.equal((await fetch(url+'/api/admin/config',{headers:auth})).status,200);assert.equal(calls,1);assert.equal((await fetch(url+'/api/status',{method:'POST'})).status,405);
  assert.match(await (await fetch(url+'/')).text(),/id="admin-panel"/);assert.equal((await fetch(url+'/admin.js')).status,200);assert.equal((await fetch(url+'/admin-manager.mjs')).status,404);
  const readonly=createMonitorServer({adminEnabled:false,collectFn:async()=>({timestamp:new Date().toISOString()}),intervalMs:60000});const other=await listen(readonly,t);assert.equal((await fetch(other+'/api/admin/config',{headers:auth})).status,403);
});
test('overview exposes state and disabled controls, but service mutations require authenticated local requests',async t=>{
  const unit='velvet-ptp-grandmaster.service',calls=[];
  const server=createMonitorServer({settings:{service:unit},adminEnabled:true,adminProxy:async(method,path,authorization,body)=>{calls.push({method,path,authorization,body});return{code:200,data:{ok:true}};},collectFn:async()=>({timestamp:new Date().toISOString(),services:[{id:unit,active:'inactive'}]}),intervalMs:60000});
  const url=await listen(server,t);
  const html=await(await fetch(url+'/')).text();assert.ok(html.indexOf('data-service="start"')<html.indexOf('id="configuration"'));assert.match(html,/data-service="start" disabled/);assert.match(html,/data-service="stop" disabled/);
  const status=await(await fetch(url+'/api/status')).json();assert.equal(status.grandmasterUnit,unit);assert.equal(status.snapshot.services[0].active,'inactive');assert.equal((await fetch(url+'/service-model.js')).status,200);
  const body=JSON.stringify({action:'stop',confirm:true});
  const request=headers=>fetch(url+'/api/admin/service',{method:'POST',headers:{'Content-Type':'application/json',...headers},body});
  assert.equal((await request({})).status,401);assert.equal((await request({...auth,Origin:'https://other.invalid'})).status,403);assert.equal(calls.length,0);
  assert.equal((await request(auth)).status,200);
  assert.deepEqual(calls,[{method:'POST',path:'/service',authorization:auth.Authorization,body:{action:'stop',confirm:true}}]);
});
