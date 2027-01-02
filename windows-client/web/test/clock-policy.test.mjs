import test from 'node:test';
import assert from 'node:assert/strict';
import {ClockPolicy,parseNtpStatus,validatePolicy,POLICY_DEFAULTS} from '../clock-policy.mjs';
import {validateConfig} from '../manager.mjs';
import {summarizeHistory,rangeFor,csvRow} from '../history.mjs';
const config={...POLICY_DEFAULTS,clockPolicy:'ptp-ntp',adjustClock:true,ntpPrimary:'192.168.25.249',ntpSecondary:'',lossSeconds:10,recoverySeconds:15};
const ack={clock:true,ntp:true};
const raw='Leap Indicator: 0(no warning)\nStratum: 2 (secondary reference)\nRoot Dispersion: 0.000002s\nPoll Interval: 6 (64s)\nPhase Offset: -0.0001234s\nLast Sync Error: 0 (The command completed successfully.)\nTime since Last Good Sync Time: 0.2s';
const status={state:'Running',source:'192.168.25.249,0x8',status:raw,queryOk:true};
function fixture(overrides={}){
  let now=0,seq=0,n={state:'stopped',pid:null,telemetry:{}},w='Stopped',failStopPtp=false,failStopNtp=false,failStartNtp=false,failMonitor=false,statusData=status,external=false,guarded=false;
  const actions=[],records=[];
  const d={
    native:()=>n,
    startNative:async c=>{assert.equal(n.state,'stopped');if(c.adjustClock){assert.equal(w,'Stopped','PTP must not start with Windows Time running');assert.equal(guarded,true);}
      if(!c.adjustClock&&failMonitor)throw Error('Adapter down');
      actions.push(c.adjustClock?'ptp:start':'monitor:start');n={state:'running',pid:77,adjust:c.adjustClock,fast:c.fastInitialSync,telemetry:{}};},
    stopNative:async()=>{if(n.state==='stopped')return;actions.push(n.adjust?'ptp:stop':'monitor:stop');if(failStopPtp)throw Error('Native stop failed');n={state:'stopped',pid:null,telemetry:{}};},
    service:async a=>{if(a==='Check'){assert.equal(w,'Stopped');assert.equal(n.state,'stopped');}
      if(a==='GuardAcquire'||a==='GuardAcquireRunning'){assert.equal(n.state,'stopped');if(a==='GuardAcquireRunning'&&w==='Running'){actions.push('ntp:stop');if(failStopNtp)throw Error('Windows Time stop failed');w='Stopped';}assert.equal(w,'Stopped');guarded=true;}
      if(a==='GuardRelease'){assert.equal(n.state,'stopped');guarded=false;}
      if(a==='Start'){guarded=false;assert.equal(n.state,'stopped','NTP must not start with ptpd present');assert.equal(w,'Stopped');actions.push('ntp:start');w='Running';if(failStartNtp)throw Error('Lost start reply');}
      if(a==='Stop'){actions.push('ntp:stop');if(failStopNtp)throw Error('Windows Time stop failed');w='Stopped';}
      if(a==='Status'){if(statusData instanceof Error)throw statusData;return {...statusData,state:w,ptpd:n.pid?[n.pid]:[]};}
      return {state:w,guarded,startupMode:guarded?'disabled':'auto',ptpd:[...(n.pid?[n.pid]:[]),...(external?[999]:[])]};}
  };
  const p=new ClockPolicy(d,{clock:()=>now,record:r=>records.push(r)});
  return {p,actions,records,config:{...config,...overrides},get w(){return w;},get guarded(){return guarded;},get n(){return n;},
    async start(){await p.start(this.config,{...ack,fastStep:true});},
    async tick(ms=0,good=false,master='001122fffe334455/01',fastStep=null){now+=ms;n.telemetry=good?{fresh:true,state:'slv',master,sample:{sequence:++seq,valid:good!=='invalid',ageMs:0}}:{fresh:false};n.telemetry.fastStep=fastStep;await p.tick();},
    failPtpStop(){failStopPtp=true;},failNtpStop(){failStopNtp=true;},failNtpStart(){failStartNtp=true;},failMonitor(){failMonitor=true;},externalW32(){w='Running';},externalGuard(){guarded=false;},externalPtp(){external=true;},setStatus(x){statusData=x;}
  };
}
async function qualify(f){for(let i=0;i<3;i++)await f.tick(1000,true);}
async function reachNtp(f){await f.start();await f.tick(10000);assert.equal(f.p.writer,'ntp');}
test('legacy config migrates to PTP only; explicit peer and policy validation',()=>{
  assert.equal(validateConfig({}).clockPolicy,'ptp-only');
  assert.throws(()=>validatePolicy({...config,ntpPrimary:'x;Start-Process'}));
  assert.throws(()=>validatePolicy({...config,ntpPrimary:''}));
  assert.throws(()=>validatePolicy({...config,adjustClock:false}));
  assert.throws(()=>validatePolicy({...config,lossSeconds:1}));
  assert.throws(()=>validatePolicy({...config,ntpSecondary:config.ntpPrimary}));
  assert.equal(validatePolicy({...config,ntpPrimary:'Example.COM.'}).ntpPrimary,'example.com');
});
test('NTP verification is conservative and offset uses native sign',()=>{
  const s=parseNtpStatus(status,config,10);assert.equal(s.valid,true);assert.equal(s.offsetNs,-123400);assert.equal(s.stratum,2);assert.equal(s.rootDispersionNs,2000);
  assert.equal(parseNtpStatus({...status,source:'Local CMOS Clock'},config,10).valid,false);
  assert.equal(parseNtpStatus({...status,status:raw.replace('0.2s','400s')},config,10).valid,false);
  assert.equal(parseNtpStatus({...status,status:raw.replace('Last Sync Error: 0','Last Sync Error: 1')},config,10).valid,false);
  assert.equal(parseNtpStatus({...status,status:'not parsed'},config,10).valid,false);
  assert.equal(parseNtpStatus({...status,status:raw.replace('Leap Indicator: 0','Leap Indicator: 3')},config,10).valid,false);
});
test('PTP preferred -> holdover -> NTP -> sustained PTP recovery, serialized handover',async()=>{
  const f=fixture();await f.start();assert.equal(f.p.writer,'none');await qualify(f);assert.equal(f.p.writer,'ptp');await f.tick(1000,true);
  await f.tick(5000);assert.equal(f.p.phase,'probe');assert.equal(f.w,'Stopped');
  await f.tick(10000);assert.equal(f.p.writer,'ntp');assert.equal(f.n.adjust,false);
  await f.tick(1000,true);await f.tick(1000,true);await f.tick(1000,true);
  assert.equal(f.p.writer,'ntp');
  for(let i=0;i<8;i++)await f.tick(2000,true);
  assert.equal(f.p.writer,'ptp');assert.equal(f.w,'Stopped');
  assert.deepEqual(f.actions,['monitor:start','monitor:stop','ptp:start','ptp:stop','monitor:start','monitor:stop','ntp:start','monitor:start','monitor:stop','ntp:stop','ptp:start']);
  await f.p.stop();assert.equal(f.p.active,false);assert.equal(f.n.state,'stopped');
});
test('missing GM starts NTP, partial recovery and changed grandmaster do not switch',async()=>{
  const f=fixture();await reachNtp(f);await f.tick(1000,true);
  for(let i=0;i<10;i++)await f.tick(2000,i%2===0);
  assert.equal(f.p.writer,'ntp');
  for(let i=0;i<12;i++)await f.tick(2000,true,i%2?'001122fffe334455/01':'aabbccfffe334455/01');
  assert.equal(f.p.writer,'ntp');await f.p.stop();assert.equal(f.w,'Stopped');
});
test('no overlap on failed native stop',async()=>{
  const f=fixture();await f.start();await qualify(f);await f.tick(1000,true);f.failPtpStop();await f.tick(6000);
  assert.equal(f.p.phase,'fault');assert.equal(f.actions.includes('ntp:start'),false);assert.equal(f.w,'Stopped');
});
test('failed NTP stop blocks active PTP',async()=>{
  const f=fixture();await reachNtp(f);f.failNtpStop();
  for(let i=0;i<12;i++)await f.tick(2000,true);
  assert.equal(f.p.phase,'fault');assert.equal(f.actions.includes('ptp:start'),false);assert.equal(f.w,'Running');
});
test('lost NTP start reply triggers cleanup and blocks replacement',async()=>{
  const f=fixture();await f.start();f.failNtpStart();await f.tick(10000);
  assert.equal(f.p.phase,'fault');assert.equal(f.w,'Stopped');assert.equal(f.actions.includes('ptp:start'),false);
});
test('external Windows Time start stops only managed PTP writer',async()=>{
  const f=fixture();await f.start();await qualify(f);f.externalW32();await f.tick(1000,true);
  assert.equal(f.p.phase,'fault');assert.equal(f.n.state,'stopped');assert.equal(f.w,'Running');assert.equal(f.actions.includes('ntp:stop'),false);
});
test('no competing ptpd while NTP active; stop only managed writers',async()=>{
  const f=fixture();await reachNtp(f);f.externalPtp();await f.tick(1000);
  assert.equal(f.p.phase,'fault');assert.equal(f.w,'Stopped');
});
test('NTP-only starts without PTP and stops explicitly',async()=>{
  const f=fixture({clockPolicy:'ntp-only'});await f.start();await f.tick(5000);assert.equal(f.p.ntp.valid,true);assert.equal(f.p.writer,'ntp');assert.equal(f.n.state,'stopped');
  await f.p.stop();assert.equal(f.p.phase,'stopped');assert.deepEqual(f.actions,['ntp:start','ntp:stop']);
});
test('unavailable NTP telemetry stops writer after timeout; wrong source stops immediately',async()=>{
  const f=fixture({clockPolicy:'ntp-only'});await f.start();f.setStatus(Error('query failed'));
  for(let i=0;i<5;i++)await f.tick(5000);
  assert.equal(f.p.phase,'fault');assert.equal(f.w,'Stopped');
  const g=fixture({clockPolicy:'ntp-only'});await g.start();g.setStatus({...status,source:'other.example'});await g.tick(5000);
  assert.equal(g.p.phase,'fault');assert.equal(g.w,'Stopped');
});
test('NTP telemetry archive separate from PTP and CSV target',async()=>{
  const range=rangeFor(10,Date.parse('2027-01-01T10:00:00Z')),timestamp=new Date(range.from+1000).toISOString();
  const r={kind:'sample',source:'ntp',valid:true,ntpOffsetNs:-1234,ntpServer:'192.168.25.249',ntpStratum:2,timestamp,session:'ntp'};
  const data=await summarizeHistory([r,{...r,source:'ptp',offsetNs:100,delayNs:50000,session:'ptp'}],range);
  assert.equal(data.stats.ptp.count,1);assert.equal(data.stats.ntp.count,1);assert.equal(data.points[0].ntp.offsetNs,-1234);assert.equal(data.points[0].ptp.offsetNs,100);
  const fields=csvRow(r).split(',');assert.equal(fields[1],'');assert.equal(fields[15],'-1234');assert.equal(fields[16],'192.168.25.249');assert.equal(fields[8],'');
});

test('a gap in qualified observations resets the continuous recovery timer',async()=>{
  const f=fixture();await reachNtp(f);await qualify(f);await f.tick(20000,true);assert.equal(f.p.writer,'ntp');assert.equal(f.p.snapshot().candidateSeconds,0);
  for(let i=0;i<8;i++)await f.tick(2000,true);assert.equal(f.p.writer,'ptp');
});

test('PowerShell configuration checks use only mocked registry and domain data',{skip:process.platform!=='win32'},async()=>{
  const {spawnSync}=await import('node:child_process');const {fileURLToPath}=await import('node:url');
  const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',fileURLToPath(new URL('./windows-time-config.ps1',import.meta.url))],{encoding:'utf8',timeout:30000});
  assert.equal(r.status,0,r.stderr+' '+r.stdout);assert.match(r.stdout,/Windows Time config mock checks: PASS/);
});

test('active PTP waits for aligned delay while fresh samples continue, without restart',async()=>{
  const f=fixture();await f.start();await qualify(f);
  assert.equal(f.p.phase,'ptp-acquiring');
  for(let i=0;i<30;i++)await f.tick(1000,'invalid');
  assert.equal(f.p.phase,'ptp-acquiring');assert.equal(f.w,'Stopped');
  assert.equal(f.actions.filter(a=>a==='ptp:start').length,1);
  await f.tick(1000,true);assert.equal(f.p.phase,'ptp');
  await f.tick(5000);assert.equal(f.p.phase,'probe');
});
test('acquisition remains bounded and loss of raw samples fails promptly',async()=>{
  const f=fixture();await f.start();await qualify(f);
  for(let i=0;i<60;i++)await f.tick(1000,'invalid');
  assert.equal(f.p.phase,'probe');assert.equal(f.w,'Stopped');
  const g=fixture();await g.start();await qualify(g);await g.tick(1000,'invalid');
  await g.tick(5000);assert.equal(g.p.phase,'probe');
  const h=fixture();await h.start();await qualify(h);await h.tick(20000);
  assert.equal(h.p.phase,'probe');
});
test('grandmaster change interrupts active acquisition immediately',async()=>{
  const f=fixture();await f.start();await qualify(f);await f.tick(1000,'invalid','aabbccfffe334455/01');
  assert.equal(f.p.phase,'probe');assert.equal(f.w,'Stopped');
});

test('fast step is explicit and one-shot across automatic PTP recovery',async()=>{
  const f=fixture({fastInitialSync:true});
  await assert.rejects(f.p.start(f.config,ack),/fast initial/);
  await f.start();assert.equal(f.n.fast,false);await qualify(f);assert.equal(f.n.fast,true);
  await f.tick(1000,true);
  const marker={status:'applied',correction_ns:200000000};
  for(let i=0;i<10;i++)await f.tick(1000,'invalid',undefined,marker);
  assert.equal(f.p.phase,'ptp-acquiring');assert.equal(f.p.writer,'ptp');
  await f.tick(1000,true,undefined,marker);assert.equal(f.p.phase,'ptp');
  await f.tick(6000);assert.equal(f.p.phase,'probe');
  for(let i=0;i<40&&f.p.writer!=='ptp';i++)await f.tick(1000,true);
  assert.equal(f.p.writer,'ptp');assert.equal(f.n.fast,false);
  const g=fixture({fastInitialSync:true});await reachNtp(g);
  for(let i=0;i<18;i++)await g.tick(1000,true);assert.equal(g.n.fast,false);assert.equal(g.p.writer,'ptp');
});
test('post-step reacquisition extension is bounded and not repeatedly extended',async()=>{
  const f=fixture({fastInitialSync:true});await f.start();await qualify(f);
  const marker={status:'applied',correction_ns:-200000000};
  for(let i=0;i<27;i++)await f.tick(1000,'invalid',undefined,marker);
  assert.equal(f.p.writer,'none');assert.equal(f.p.phase,'probe');
});

test('PTP-only holds guard on loss and releases only after confirmed stop',async()=>{
  const f=fixture({clockPolicy:'ptp-only'});await f.start();assert.equal(f.guarded,true);await qualify(f);await f.tick(1000,true);await f.tick(6000);await f.tick(20000);
  assert.equal(f.p.phase,'probe');assert.equal(f.guarded,true);assert.equal(f.actions.includes('ntp:start'),false);await f.p.stop();assert.equal(f.guarded,false);
});
test('external startup change fails closed',async()=>{
  const f=fixture();await f.start();await qualify(f);f.externalGuard();await f.tick(1000,true);assert.equal(f.p.phase,'fault');assert.equal(f.n.state,'stopped');
});
