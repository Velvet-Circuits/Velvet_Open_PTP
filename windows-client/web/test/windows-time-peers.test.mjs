// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createSocket} from 'node:dgram';
import {Manager,DEFAULT_CONFIG} from '../manager.mjs';
import {createServer} from '../server.mjs';
import {requestPacket,checkReply,probePeer} from '../ntp-probe.mjs';

const config={...DEFAULT_CONFIG,clockPolicy:'ntp-only',adjustClock:true,ntpPrimary:'192.168.25.249',ntpSecondary:'time.google.com'};
async function fixture(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'velvet-peers-test-'));
  let current='time.windows.com,0x9',backup=false,calls=[];
  const target=c=>c.ntpPrimary+',0x8'+(c.ntpSecondary?' '+c.ntpSecondary+',0xA':'');
  const manager=new Manager({dataDir:dir,webDir:dir,engine:path.join(dir,'unused.exe'),
    inspect:async()=>({w32time:'Stopped',ptpd:[],ntpConfig:{peers:current}}),
    service:async(action,c)=>{calls.push(action);if(action==='Configure'){if(c.expectedCurrent!==current)throw Error('Peer list changed after preview');backup=true;current=target(c);}return {state:'Stopped',ptpd:[],currentPeers:current,targetPeers:target(c),backupExists:backup};},
    probe:async peer=>({peer,ok:true,stratum:1,detail:'Valid NTP reply'})});
  await manager.init();await manager.save(config);t.after(async()=>{await manager.archive.flush();await fs.rm(dir,{recursive:true,force:true});});
  return {manager,calls,change:v=>current=v,get current(){return current;}};
}
test('peer configuration requires preview, consent, idle state and exact saved config',async t=>{
  const f=await fixture(t);const m=f.manager;
  await assert.rejects(m.configureWindowsTime({confirmed:true,planId:'bad'}));
  const p=await m.planWindowsTime();assert.equal(p.targetPeers,'192.168.25.249,0x8 time.google.com,0xA');assert.equal(f.current,'time.windows.com,0x9');
  await assert.rejects(m.configureWindowsTime({planId:p.planId,confirmed:false}));
  m.policyStartPending=true;await assert.rejects(m.configureWindowsTime({planId:p.planId,confirmed:true}));m.policyStartPending=false;
  await m.save({...config,ntpSecondary:'time.cloudflare.com'});await assert.rejects(m.configureWindowsTime({planId:p.planId,confirmed:true}));
  const q=await m.planWindowsTime();f.change('external.example,0x8');
  await assert.rejects(m.configureWindowsTime({planId:q.planId,confirmed:true}),/changed/);
  const a=await m.planWindowsTime(),r=await m.configureWindowsTime({planId:a.planId,confirmed:true});assert.equal(r.currentPeers,'192.168.25.249,0x8 time.cloudflare.com,0xA');assert.equal(r.backupExists,true);
  await assert.rejects(m.configureWindowsTime({planId:a.planId,confirmed:true}));assert.equal(m.state,'stopped');
  m.state='running';await assert.rejects(m.planWindowsTime());await assert.rejects(m.probeWindowsTime());m.state='stopped';
  assert.equal((await m.probeWindowsTime()).results.length,2);
});
test('HTTP peer management is authenticated, origin-checked, POST-only and requires confirmation',async t=>{
  const {manager}=await fixture(t),token='b'.repeat(64),server=createServer({manager,token,port:0});await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  const url='http://127.0.0.1:'+server.address().port,headers={'Content-Type':'application/json',Authorization:'Bearer '+token};
  const post=(route,body,h=headers)=>fetch(url+'/api/windows-time/'+route,{method:'POST',headers:h,body:JSON.stringify(body)});
  assert.equal((await post('plan',{}, {'Content-Type':'application/json'})).status,401);
  assert.equal((await post('plan',{}, {...headers,Origin:'https://example.com'})).status,403);
  assert.equal((await fetch(url+'/api/windows-time/plan',{headers})).status,405);
  assert.equal((await post('plan',{ntpPrimary:'other.example'})).status,400);
  const plan=await (await post('plan',{})).json();
  assert.equal((await post('configure',{planId:plan.planId,confirmed:false})).status,400);
  assert.equal((await post('configure',{planId:plan.planId,confirmed:true,ntpPrimary:'other.example'})).status,400);
  assert.equal((await post('configure',{planId:plan.planId,confirmed:true})).status,200);
  assert.equal((await post('probe',{})).status,200);
});
test('NTP probe rejects unauthenticated/malformed reply and accepts matching server response',async t=>{
  const req=requestPacket(1700000000000,Buffer.from([1,2])),reply=Buffer.alloc(48);reply[0]=0x24;reply[1]=2;req.copy(reply,24,40,48);reply.writeUInt32BE(123,40);
  assert.equal(checkReply(reply,req),null);assert.match(checkReply(reply.subarray(0,20),req),/Short/);
  const wrong=Buffer.from(reply);wrong[24]^=1;assert.match(checkReply(wrong,req),/mismatch/);
  const unsynced=Buffer.from(reply);unsynced[0]=0xe4;assert.match(checkReply(unsynced,req),/not synchronized/);
  const server=createSocket('udp4');t.after(()=>server.close());await new Promise(r=>server.bind(0,'127.0.0.1',r));
  server.on('message',(msg,remote)=>{const b=Buffer.from(reply);msg.copy(b,24,40,48);server.send(b,remote.port,remote.address);});
  const data=await probePeer('fixture',{resolve:async()=>({address:'127.0.0.1',family:4}),port:server.address().port,timeoutMs:1000});
  assert.equal(data.ok,true);assert.equal(data.stratum,2);
});
test('PowerShell peer transactions use only in-memory registry and service doubles',{skip:process.platform!=='win32'},()=>{
  const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',fileURLToPath(new URL('./windows-time-peers.ps1',import.meta.url))],{encoding:'utf8',timeout:30000});
  assert.equal(r.status,0,r.stderr+' '+r.stdout);assert.match(r.stdout,/Windows Time peer transaction mock checks: PASS/);
});
