import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';
import {once} from 'node:events';
import http from 'node:http';
import {Telemetry} from '../telemetry.mjs';
import {POLICY_DEFAULTS} from '../clock-policy.mjs';
import {Manager,validateConfig,checkPreflight} from '../manager.mjs';
import {createServer} from '../server.mjs';
import {readHistory,rangeFor} from '../history.mjs';

const guid='{11111111-2222-3333-4444-555555555555}';
const config={interfaceGuid:guid,domain:10,adjustClock:false,legacyTimestamp:false,allowSharedPorts:false,...POLICY_DEFAULTS};
const inventory={adapters:[{guid,status:'Up'}],listeners:[],ptpd:[],elevated:true,w32time:'Stopped'};
const line='2026-01-01 12:00:02:000000000, slv, 001122fffe334455/01, 0.000034700, -0.000004800, 0.000035100, 0.000034900, -72040';

test('CSV units, zero delay, invalid delay, stale samples, state changes and diagnostics',()=>{
  let now=0;const t=new Telemetry(()=>now);t.ingest('2026-12-30 17:55:21:350848700, lstn');assert.equal(t.snapshot({running:true}).quality,'LISTENING');
  t.ingest(line.replace('0.000034700','0.000000000'));assert.equal(t.snapshot({running:true}).quality,'ACQUIRING');
  t.ingest(line);let s=t.snapshot({running:true,adjustClock:true});assert.equal(s.quality,'DISCIPLINING');assert.equal(s.sample.delayUs,34.7);assert.equal(s.sample.offsetUs,-4.8);assert.equal(s.sample.driftPpm,-72.04);
  t.ingest('2026-12-30 (ptpd info) RXDIAG ms=10000 udp319=63 udp320=68 sync=10 follow=10 pairs=10 reordered=5');assert.equal(t.snapshot().rx.reordered,5);
  t.ingest('TSCAP interface_index=3 read_only=1 packet_timestamping_enabled_by_client=0');t.ingest('TSCLOCK mode=precise source=GetSystemTimePreciseAsFileTime timestamp_site=application-before-recvfrom');assert.equal(t.snapshot().timestamp.mode,'precise');assert.equal(t.snapshot().caps.length,1);
  t.ingest('updateDelay rejected negative E2E path delay');t.ingest('No master; reopening PTP sockets');assert.equal(t.snapshot().rejectedDelayCount,1);assert.equal(t.snapshot().recoveryCount,1);
  now=5001;assert.equal(t.snapshot({running:true}).quality,'WAITING / STALE');t.ingest('2026-12-30 17:55:29:350848700, init');assert.equal(t.snapshot().sample,null);
  t.ingest(line.replace('0.000034700','633437444.854578799'));assert.equal(t.snapshot({running:true}).sample.valid,false);
  for(let i=0;i<1000;i++)t.ingest(line);assert.equal(t.snapshot().history.length,600);assert.equal(t.snapshot().lines.length,300);
});

test('configuration and explicit safety preflight',()=>{
  assert.deepEqual(validateConfig(config),config);assert.throws(()=>validateConfig({...config,domain:128}));assert.throws(()=>validateConfig({...config,interfaceGuid:'& calc'}));assert.throws(()=>validateConfig({...config,adjustClock:'false'}));assert.throws(()=>validateConfig({...config,extra:true}));
  assert.deepEqual(checkPreflight(config,inventory),config);assert.throws(()=>checkPreflight(config,{...inventory,ptpd:[123]}));assert.throws(()=>checkPreflight(config,{...inventory,listeners:[{port:319}]}));
  assert.throws(()=>checkPreflight(config,{...inventory,preflightAvailable:false}));
  const active={...config,adjustClock:true};assert.throws(()=>checkPreflight(active,inventory));assert.throws(()=>checkPreflight(active,{...inventory,w32time:'Running'},{clock:true}));assert.throws(()=>checkPreflight(active,{...inventory,elevated:false},{clock:true}));assert.deepEqual(checkPreflight(active,inventory,{clock:true}),active);
  const shared={...config,allowSharedPorts:true};assert.throws(()=>checkPreflight(shared,inventory));assert.deepEqual(checkPreflight(shared,{...inventory,listeners:[{port:320}]},{shared:true}),shared);
});

async function fixture(t){const root=await fs.mkdtemp(path.join(os.tmpdir(),'velvet-management-test-'));const exe=path.join(root,'fake.exe');await fs.writeFile(exe,'not executed');let child;const manager=new Manager({dataDir:root,webDir:root,engine:exe,inspect:async()=>inventory,launch:()=>{child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();return child;}});t.after(async()=>{await manager.archive.flush();await fs.rm(root,{recursive:true,force:true});});await manager.init();await manager.save(config);return {manager,child:()=>child};}

test('manager persists settings, reads real log lines, controls only managed child and confirms exit',async t=>{
  const {manager,child}=await fixture(t);await manager.start();await assert.rejects(manager.start());await assert.rejects(manager.save(config));child().stdout.write('STARTED 987\n');assert.equal(manager.state,'running');
  await fs.writeFile(manager.log,line.slice(0,40));await manager.pollLog();assert.equal(manager.snapshot().telemetry.sample,null);await fs.appendFile(manager.log,line.slice(40)+'\r\n');await manager.pollLog();assert.equal(manager.snapshot().telemetry.sample.offsetUs,-4.8);
  const data=once(child().stdin,'data');manager.requestStop();assert.equal(String((await data)[0]),'stop\n');assert.equal(manager.state,'stopping');child().stdout.write('STOP_SENT\nEXIT 0\n');await manager.onClose(child(),0);assert.equal(manager.state,'stopped');assert.equal(manager.snapshot().pid,null);assert.equal(manager.snapshot().exitCode,0);
  await manager.pollLog();await manager.archive.flush();const records=[];for await(const r of readHistory(manager.archive.directory,rangeFor(10)))records.push(r);assert.equal(records.filter(r=>r.kind==='sample').length,1);assert.equal(records.find(r=>r.kind==='sample').offsetNs,-4800);assert.ok(records.some(r=>r.event==='engine_stopped'));assert.equal(new Set(records.map(r=>r.session)).size,1);
});

test('failed graceful stop and uncertain supervisor exit never launch a replacement',async t=>{
 const {manager,child}=await fixture(t);await manager.start();child().stdout.write('STARTED 555\n');manager.requestStop();child().stdout.write('STOP_ERROR private console not verified\n');assert.equal(manager.state,'running');await manager.onClose(child(),1);assert.equal(manager.state,'uncertain');await assert.rejects(manager.start());
});

test('missing launch acknowledgement remains uncertain even on a zero supervisor exit',async t=>{
 const {manager,child}=await fixture(t); await manager.start();
 await manager.onClose(child(),0); assert.equal(manager.state,'uncertain');
 assert.equal(manager.snapshot().pid,null);assert.equal(manager.snapshot().exitCode,null);
 await assert.rejects(manager.start());await assert.rejects(manager.save(config));
 assert.throws(()=>manager.requestStop());
});

test('explicit pre-launch failure or native exit permits restart',async t=>{
 const {manager,child}=await fixture(t);await manager.start();
 child().stdout.write('NOT_STARTED\n');await manager.onClose(child(),1);
 assert.equal(manager.state,'stopped');assert.equal(manager.snapshot().exitCode,1);
 await manager.start();child().stdout.write('EXIT 0\n');await manager.onClose(child(),0);
 assert.equal(manager.state,'stopped');assert.equal(manager.snapshot().exitCode,0);
});

test('a failed supervisor spawn is safe to retry; a post-launch error is not',async t=>{
 const {manager,child}=await fixture(t);await manager.start();
 child().emit('error',new Error('spawn failed'));await manager.onClose(child(),-1);
 assert.equal(manager.state,'stopped');
 await manager.start();child().pid=123;child().emit('error',new Error('supervisor error'));
 await manager.onClose(child(),1);assert.equal(manager.state,'uncertain');
});

test('a pre-launch marker cannot override an acknowledged native launch',async t=>{
 const {manager,child}=await fixture(t);await manager.start();
 child().stdout.write('NOT_STARTED\nSTARTED 555\nNOT_STARTED\n');await manager.onClose(child(),1);
 assert.equal(manager.state,'uncertain');assert.equal(manager.snapshot().pid,555);
 await assert.rejects(manager.start());
});

test('HTTP loopback: read only, token, host and origin validation, malformed JSON, allowed routes',async t=>{
 const {manager}=await fixture(t);const token='a'.repeat(64),server=createServer({manager,token,port:0});await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));const url=`http://127.0.0.1:${server.address().port}`,headers={'Authorization':`Bearer ${token}`,'Content-Type':'application/json'};
 assert.equal((await fetch(url+'/')).status,200);assert.equal((await fetch(url+'/app.js')).status,200);assert.equal((await fetch(url+'/history-view.mjs')).status,200);assert.equal((await fetch(url+'/overview.mjs')).status,200);assert.equal((await fetch(url+'/api/status')).status,200);
 const post=(route,body,h=headers)=>fetch(url+route,{method:'POST',headers:h,body:JSON.stringify(body)});
 assert.equal((await post('/api/config',config,{'Content-Type':'application/json'})).status,401);assert.equal((await post('/api/config',config,{...headers,Origin:'https://example.com'})).status,403);
 assert.equal((await post('/api/config',{...config,domain:999})).status,400);assert.equal((await post('/api/config',{...config,domain:11})).status,200);assert.equal(manager.config.domain,11);
 assert.equal((await post('/api/inventory',{})).status,200);assert.equal((await post('/api/not-a-route',{})).status,404);assert.equal((await fetch(url+'/api/log',{headers})).status,404);
 const history=await fetch(url+'/api/history?minutes=20');assert.equal(history.status,200);assert.equal((await history.json()).stats.ptp.count,0);
 assert.equal((await fetch(url+'/api/history?minutes=13')).status,400);
 assert.equal((await fetch(url+'/api/history.csv')).status,401);
 const csv=await fetch(url+'/api/history.csv?minutes=20',{headers});assert.equal(csv.status,200);assert.match(await csv.text(),/^timestamp,ptp_offset_ns,/);
 assert.equal((await fetch(url+'/../secret.txt')).status,404);
 const hostStatus=await new Promise((resolve,reject)=>{const req=http.get(url,{headers:{Host:'example.com'}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);});assert.equal(hostStatus,403);
});

test('fast initial step requires active PTP, bounded threshold and separate acknowledgement',()=>{
  assert.equal(validateConfig({}).fastInitialSync,false);
  const active={...config,adjustClock:true,fastInitialSync:true,fastInitialThresholdMs:100};
  assert.throws(()=>validateConfig({...active,adjustClock:false}));
  assert.throws(()=>validateConfig({...active,clockPolicy:'ntp-only',ntpPrimary:'time.google.com'}));
  for(const ms of [0,49,501,100.5,'100'])assert.throws(()=>validateConfig({...active,fastInitialThresholdMs:ms}));
  assert.throws(()=>validateConfig({...active,fastInitialSync:'true'}));
  assert.throws(()=>checkPreflight(active,inventory,{clock:true}),/fast initial/);
  assert.deepEqual(checkPreflight(active,inventory,{clock:true,fastStep:true}),active);
});
test('fast step diagnostics invalidate pre-step samples and archive the event once',()=>{
  const records=[];const t=new Telemetry(()=>0,r=>records.push(r));
  t.ingest('FASTSTEP status=armed threshold_ms=100');t.ingest(line);
  assert.equal(t.snapshot().sample.valid,true);
  t.ingest('FASTSTEP status=applied correction_ns=-200000000');
  assert.equal(t.snapshot().sample,null);assert.equal(t.snapshot().fastStep.correction_ns,-200000000);
  t.ingest(line);assert.equal(t.snapshot().sample.valid,true);
  t.ingest('FASTSTEP status=applied correction_ns=-200000000');assert.equal(t.snapshot().sample.valid,true);
  assert.equal(records.filter(r=>r.event==='fast_initial_step'&&r.detail.status==='applied').length,1);
});

test('password login requires same origin and grants revocable access',async t=>{
 const {AdminAuth,makeVerifier}=await import('../admin-auth.mjs');
 const {manager}=await fixture(t);const password='test-password-only';const auth=new AdminAuth(await makeVerifier(password));
 const server=createServer({manager,auth,port:0});await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const url='http://127.0.0.1:'+server.address().port,headers={'Content-Type':'application/json',Origin:url};
 const post=(route,data,h=headers)=>fetch(url+route,{method:'POST',headers:h,body:JSON.stringify(data)});
 assert.equal((await post('/api/unlock',{password},{'Content-Type':'application/json'})).status,403);
 assert.equal((await post('/api/unlock',{password},{...headers,Origin:'https://example.com'})).status,403);
 assert.equal((await post('/api/config',config)).status,401);
 const login=await post('/api/unlock',{password});assert.equal(login.status,200);const {token}=await login.json();const session={...headers,Authorization:'Bearer '+token};
 assert.equal((await post('/api/inventory',{},session)).status,200);
 assert.equal((await post('/api/lock',{},session)).status,200);
 assert.equal((await post('/api/inventory',{},session)).status,401);
});
