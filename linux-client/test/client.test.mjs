import test from 'node:test';
import assert from 'node:assert/strict';
import {defaults,renderProfile,validateProfile,parsePmc,summarize,parseTimestampCaps,parseSystemServo,statusOf} from '../model.mjs';
import {createServer} from '../server.mjs';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {rangeFor,readHistory,summarizeHistory,csvRow} from '../history.mjs';
import {normalizeProfile} from '../admin.mjs';
const profile={...defaults,interface:'enp4s0'};
const pmc=`a-1 seq 0 RESPONSE MANAGEMENT PORT_DATA_SET
 portState SLAVE
a-0 seq 1 RESPONSE MANAGEMENT TIME_STATUS_NP
 gmPresent true
 gmIdentity b
 master_offset -840
a-0 seq 2 RESPONSE MANAGEMENT CURRENT_DATA_SET
 meanPathDelay 3210
 stepsRemoved 1
a-0 seq 3 RESPONSE MANAGEMENT DEFAULT_DATA_SET
 domainNumber 10
 clockIdentity a
a-0 seq 4 RESPONSE MANAGEMENT TIME_PROPERTIES_DATA_SET
 currentUtcOffset 37
 currentUtcOffsetValid 1
 ptpTimescale 1`;
test('strict client-only profile and isolated sockets',()=>{
  const text=renderProfile(profile);
  assert.match(text,/clientOnly 1/);assert.match(text,/domainNumber 10/);assert.match(text,/\[enp4s0\]/);assert.match(text,/uds_ro_address \/run\/velvet-ptp-client\/ptp4lro/);
  for(const p of [{...profile,interface:'enp4s0\nserverOnly 1'},{...profile,interface:'global'},{...profile,domain:128},{...profile,domain:'10'},{...profile,serverOnly:1}])assert.throws(()=>validateProfile(p));
});
test('PMC parses signed offsets and rejects non-client or missing GM',()=>{
 const s=summarize(parsePmc(pmc));assert.equal(s.offsetNs,-840);assert.equal(s.pathDelayNs,3210);assert.equal(s.grandmaster,'b');assert.equal(s.utcOffset,37);
 for(const text of [pmc.replace('SLAVE','MASTER'),pmc.replace('gmPresent true','gmPresent false'),''])assert.equal(summarize(parsePmc(text)).offsetNs,null);
});
test('hardware precision is not claimed without system servo',()=>{
 const s=summarize(parsePmc(pmc));
 assert.equal(statusOf(s,null,'hardware'),'PHC tracking — system unverified');
 assert.equal(statusOf(s,{offsetNs:10000,servoState:2},'hardware'),'outside target');
 assert.equal(statusOf(s,{offsetNs:500,servoState:2},'hardware'),'within target (reported)');
 assert.equal(statusOf(s,null,'software'),'within target (reported)');
});
test('timestamping and stale system servo parsing',()=>{
 const c=parseTimestampCaps('Capabilities:\n hardware-transmit\n hardware-receive\n hardware-raw-clock\nPTP Hardware Clock: 0');
 assert.equal(c.phc,0);assert.ok(c.hardwareTx&&c.hardwareRx&&c.hardwareRaw);
 const now=Date.now();const rec=JSON.stringify({MESSAGE:'phc2sys[20]: CLOCK_REALTIME phc offset -700 s2 freq +1600 delay 300',__REALTIME_TIMESTAMP:String(now*1000)});
 assert.equal(parseSystemServo(rec,now).offsetNs,-700);assert.equal(parseSystemServo(rec,now+11000),null);
});
test('modern ethtool timestamp provider and bridge capabilities',()=>{
 const output='Capabilities:\n hardware-transmit\n software-transmit\n hardware-receive\n software-receive\n software-system-clock\n hardware-raw-clock\nHardware timestamp provider index: 0\nHardware timestamp provider qualifier: Precise (IEEE 1588 quality)\nHardware timestamp source: MAC';
 const c=parseTimestampCaps(output);
 assert.equal(c.phc,0);assert.equal(c.qualifier,'Precise');assert.ok(c.hardwareTx&&c.hardwareRx&&c.hardwareRaw&&c.softwareTx);
 assert.equal(parseTimestampCaps(output.replace('Precise','Approx')).phc,null);
 const bridge=parseTimestampCaps('Capabilities:\n software-receive\n software-system-clock\nPTP Hardware Clock: none');
 assert.equal(bridge.phc,null);assert.equal(bridge.softwareTx,false);
});
test('local dashboard and validation API using synthetic fixture', async()=>{
 const snapshot={timestamp:new Date().toISOString(),ptp:summarize(parsePmc(pmc)),systemServo:null,services:[],errors:[],status:'PHC tracking — system unverified'};
 const server=createServer({collectFn:async()=>snapshot,discoverFn:async()=>[],managedProfileFn:async()=>null,pollMs:50000,adminAvailableFn:async()=>true,adminFn:async(session,action,data)=>{
    if(action==='info')return {code:200,data:{configured:true,authenticated:session==='a'.repeat(64)}};
    if(action==='login')return data.password==='example password'?{code:200,data:{session:'a'.repeat(64)}}:{code:401,data:{error:'Invalid password'}};
    if(action==='logout')return {code:200,data:{authenticated:false}};
    if(session!=='a'.repeat(64))return {code:401,data:{error:'Session required'}};
    return {code:200,data:{action,data}};
 }});
 server.listen(0,'127.0.0.1');await once(server,'listening');const addr='http://127.0.0.1:'+server.address().port;
 try{
  const page=await fetch(addr);assert.equal(page.status,200);assert.match(await page.text(),/Linux Client/);assert.equal((await fetch(addr+'/history-view.mjs')).status,200);
  const status=await (await fetch(addr+'/api/status')).json();assert.equal(status.snapshot.ptp.offsetNs,-840);
  const csv=await (await fetch(addr+'/api/history.csv')).text();assert.match(csv,/-840/);
  const post=body=>fetch(addr+'/api/profile/preview',{method:'POST',headers:{origin:addr,'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await post(profile)).status,200);assert.equal((await post({...profile,domain:-1})).status,400);
  assert.equal((await fetch(addr+'/api/profile/preview',{method:'POST',headers:{origin:'https://example.com','content-type':'application/json'},body:JSON.stringify(profile)})).status,403);
  assert.equal((await fetch(addr+'/api/start',{method:'POST'})).status,405);
  const admin=(action,body,cookie='',origin=addr,authorization='')=>fetch(addr+'/api/admin/'+action,{method:'POST',headers:{origin,'content-type':'application/json',cookie,authorization},body:JSON.stringify(body)});
  const info=await (await fetch(addr+'/api/admin/info')).json();assert.deepEqual(info,{enabled:true,configured:true,authenticated:false});
  assert.equal((await admin('status',{},'','', 'Bearer '+'a'.repeat(64))).status,403);
  assert.equal((await admin('status',{},'',addr,'Bearer '+'a'.repeat(64))).status,401);
  assert.equal((await admin('login',{password:'example password'},'','https://example.com')).status,403);
  assert.equal((await admin('login',{password:'incorrect'})).status,401);
  const login=await admin('login',{password:'example password'});
  assert.equal(login.status,200);assert.deepEqual(await login.json(),{authenticated:true});
  const header=login.headers.get('set-cookie');assert.match(header,/HttpOnly/);assert.match(header,/SameSite=Strict/);
  const cookie=header.split(';')[0];
  assert.deepEqual(await (await fetch(addr+'/api/admin/info',{headers:{cookie}})).json(),{enabled:true,configured:true,authenticated:true});
  assert.equal((await admin('status',{},cookie,'https://example.com')).status,403);
  assert.equal((await admin('arbitrary',{},cookie)).status,405);
  assert.deepEqual(await (await admin('service',{action:'start'},cookie)).json(),{action:'service',data:{action:'start'}});
  const logout=await admin('logout',{},cookie);assert.equal(logout.status,200);assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
  assert.equal((await fetch(addr+'/api/status')).status,200);
 }finally{server.close();server.closeAllConnections();await once(server,'close');}
});
test('persistent history retains extrema, statistics, events and native CSV rows',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'velvet-history-'));
 const now=Date.now(),range=rangeFor('10',now),stamp=new Date(now-3000).toISOString();
 const rows=[{kind:'sample',source:'ptp',timestamp:stamp,offsetNs:-21000,delayNs:4400,servoState:2},
  {kind:'sample',source:'ptp',timestamp:stamp,offsetNs:45000,delayNs:4500,servoState:2},
  {kind:'sample',source:'system',timestamp:stamp,offsetNs:220,delayNs:2700,servoState:2},
  {kind:'event',timestamp:stamp,event:'grandmaster_lost',detail:{from:'a',to:null}}];
 try{
  await writeFile(join(dir,stamp.slice(0,13)+'.jsonl'),rows.map(JSON.stringify).join('\n')+'\n{"incomplete":');
  const result=await summarizeHistory(readHistory(dir,range),range);
  assert.equal(result.stats.ptp.count,2);assert.equal(result.stats.ptp.overTarget,2);
  assert.equal(result.stats.ptp.maxNs,45000);assert.equal(result.stats.ptp.delayMeanNs,4450);
  assert.equal(result.points[0].ptp.minNs,-21000);assert.equal(result.points[0].ptp.maxNs,45000);
  assert.equal(result.stats.system.count,1);assert.equal(result.events.length,3);
  assert.match(csvRow(rows[0]),/,-21000,,ptp,4400,2/);
  assert.throws(()=>rangeFor('999999'));
  const snap={timestamp:new Date().toISOString(),ptp:summarize(parsePmc(pmc)),systemServo:null,services:[],errors:[],status:'PHC tracking'};
  const server=createServer({managedProfileFn:async()=>({...profile,syncSystemClock:true}),managedCollectFn:async()=>snap,historyDir:dir,pollMs:50000});
  server.listen(0,'127.0.0.1');await once(server,'listening');const addr='http://127.0.0.1:'+server.address().port;
  try{
   const data=await (await fetch(addr+'/api/history?minutes=10')).json();assert.equal(data.persistent,true);assert.equal(data.stats.ptp.count,2);
   const csv=await (await fetch(addr+'/api/history.csv?minutes=10')).text();assert.match(csv,/grandmaster_lost/);assert.match(csv,/,-21000,,ptp/);
   assert.equal((await fetch(addr+'/api/history?minutes=999999')).status,400);
  }finally{server.close();server.closeAllConnections();await once(server,'close');}
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('legacy managed profile defaults to PTP only and retains explicit opt-in',()=>{
 const old={...profile,syncSystemClock:false,expectedUtcOffset:37};
 const p=normalizeProfile(old);assert.equal(p.clockPolicy,'ptp-only');assert.equal(p.syncSystemClock,false);
 assert.equal(p.ptpLossSeconds,30);assert.equal(p.ptpRecoverySeconds,60);
 const explicit={...p,clockPolicy:'ntp-only',ntpPrimary:'192.168.24.20'};assert.deepEqual(normalizeProfile(explicit),explicit);
});
test('NTP estimates are separate from PTP target excursions and exported separately',async()=>{
 const now=Date.now(),range=rangeFor('10',now),stamp=new Date(now-3000).toISOString();
 const ntp={kind:'sample',source:'ntp',timestamp:stamp,offsetNs:50000,server:'192.168.24.20',stratum:3,rootDispersionNs:100000,delayNs:1000000};
 const ptp={kind:'sample',source:'ptp',timestamp:stamp,offsetNs:12000};
 const result=await summarizeHistory([ntp,ptp],range);
 assert.equal(result.stats.ntp.count,1);assert.equal(result.stats.ntp.maxNs,50000);assert.equal(result.stats.ntp.overTarget,0);
 assert.equal(result.stats.ptp.overTarget,1);assert.equal(result.events.length,1);assert.equal(result.points[0].ntp.offsetNs,50000);
 assert.match(csvRow(ntp),/,50000,192\.168\.24\.20,3,100000,/);
});
