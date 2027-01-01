// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {Telemetry} from '../telemetry.mjs';
import {overview} from '../public/overview.mjs';

const parent='001122fffe334455/01',other='aabbccfffe334455/01';
function fixture(){
  let now=0;
  const t=new Telemetry(()=>now);
  const add=(ms,ns=5000,gm=parent,delay='0.000034700')=>{
    now=ms;t.ingest(`2027-01-01 20:00:00:000000000, slv, ${gm}, ${delay}, ${(ns/1e9).toFixed(9)}, 0.000035100, 0.000034900, -71000`);
  };
  return {t,add,advance:n=>{now=n;},q:(running=true)=>t.snapshot({running,adjustClock:true}).offsetQuality,fill:(start=0,gm=parent)=>{for(let i=0;i<=60;i++)add(start+i*1000,-5000,gm);}};
}

test('live percentile is nearest-rank absolute, based on every original sample in the full 60 s window',()=>{
  const f=fixture();
  // 58/61 samples are 5 µs, three are outliers; nearest rank #58 is 5 µs.
  for(let i=0;i<60;i++)f.add(i*1000,i>=58?(-1)**i*90000:-5000);
  assert.equal(f.q().ready,false);assert.equal(f.q().p95Ns,null);assert.equal(f.q().count,60);
  f.add(60000,-90000);assert.deepEqual(f.q(),{windowMs:60000,spanMs:60000,count:61,ready:true,p95Ns:5000});
  f.add(61000,90000);assert.equal(f.q().count,61);assert.equal(f.q().p95Ns,90000);
  // A new sample moves the exact rolling boundary, regardless of graph/archive range.
  for(let i=62;i<=122;i++)f.add(i*1000,-2000);
  assert.equal(f.q().p95Ns,2000);
});

test('live quality expires after stale/invalid data and does not mix parents, states, restarts or clock steps',()=>{
  const f=fixture();f.fill();assert.equal(f.q().p95Ns,5000);
  f.advance(65001);assert.equal(f.q(),null);
  f.add(66000,90000);assert.equal(f.q().count,1);assert.equal(f.q().p95Ns,null);
  f.fill(67000);assert.equal(f.q().p95Ns,5000);
  f.add(128000,0,parent,'0.000000000');assert.equal(f.q(),null);
  f.add(129000,5000);assert.equal(f.q().count,1);
  f.fill(130000);assert.equal(f.q().ready,true);
  f.add(191000,70000,other);assert.equal(f.q().count,1);assert.equal(f.q().ready,false);
  f.fill(192000,other);assert.equal(f.q().ready,true);
  f.t.ingest('FASTSTEP status=applied correction_ns=-200000000');assert.equal(f.q(),null);
  f.add(253000,90000,other);assert.equal(f.q().count,1);assert.equal(f.q().ready,false);
  f.fill(254000,other);assert.equal(f.q().ready,true);
  f.t.ingest('2027-01-01 20:00:00:000000000, lstn');assert.equal(f.q(),null);
  f.add(315000,5000,other);assert.equal(f.q().count,1);
  f.t.reset();assert.equal(f.q(),null);f.fill(316000);assert.equal(f.q().ready,true);assert.equal(f.q(false),null);
  f.t.ingest('No master for 30 s; reopening sockets');assert.equal(f.q(),null);
  f.add(377000,5000);assert.equal(f.q().count,1);assert.equal(f.q().ready,false);
});

const snap=()=>({state:'running',nativeState:'running',config:{clockPolicy:'ptp-only',domain:10,adjustClock:true},runConfig:{clockPolicy:'ptp-only',domain:10,adjustClock:true},
  policy:{active:false},telemetry:{state:'slv',fresh:true,ageMs:200,sample:{valid:true,ageMs:200,offsetUs:-28.18,delayUs:97.51},offsetQuality:{windowMs:60000,spanMs:60000,count:61,ready:true,p95Ns:65000}}});

test('overview uses selected target immediately for current offset and separately colors P95',()=>{
  const s=snap();
  let o=overview(s,10000);
  assert.equal(o.status,'OUTSIDE TARGET (reported)');assert.equal(o.statusTone,'warn');assert.equal(o.offsetTone,'warn');assert.equal(o.p95Tone,'warn');assert.equal(o.offsetNs,-28180);assert.equal(o.p95Ns,65000);assert.equal(o.domain,10);assert.equal(o.domainNote,'Port: SLAVE');
  o=overview(s,50000);assert.equal(o.status,'WITHIN TARGET (reported)');assert.equal(o.offsetTone,'good');assert.equal(o.p95Tone,'warn');
  o=overview(s,100000);assert.equal(o.p95Tone,'good');
  s.telemetry.sample.offsetUs=-10;assert.equal(overview(s,10000).statusTone,'good');
  s.telemetry.offsetQuality={count:12,spanMs:11000,ready:false,p95Ns:null};o=overview(s);assert.equal(o.p95Ns,null);assert.match(o.p95Note,/Collecting 60 s.*12.*11 s/);
});

test('overview distinguishes PTP clock writing, monitor-only, NTP writer, holdover and acquisition',()=>{
  const s=snap();s.runConfig.adjustClock=false;
  let o=overview(s,100000);assert.equal(o.status,'MONITORING');assert.equal(o.offsetTone,'');assert.equal(o.p95Tone,'');assert.equal(o.source,'PTP · monitor only');
  s.policy={active:true,writer:'ntp',phase:'ntp',ntp:{valid:true,status:'NTP VERIFIED'},config:{clockPolicy:'ptp-ntp',domain:10}};
  o=overview(s);assert.equal(o.status,'NTP VERIFIED');assert.match(o.offsetNote,/PTP monitor.*NTP writes/);assert.equal(o.offsetTone,'');assert.equal(o.p95Ns,65000);
  s.policy.ntp={valid:false,status:'NTP TELEMETRY STALE'};
  assert.equal(overview(s).statusTone,'warn');
  s.policy={active:true,writer:'none',phase:'probe',recoveryRequired:true,config:{clockPolicy:'ptp-ntp'}};
  o=overview(s);assert.equal(o.status,'HOLDOVER');assert.notEqual(o.statusTone,'good');s.policy.recoveryRequired=false;assert.equal(overview(s).status,'ACQUIRING');
  s.policy={active:true,writer:'ptp',phase:'ptp-acquiring'};s.runConfig.adjustClock=true;assert.equal(overview(s).status,'ACQUIRING');
  s.policy={active:true,writer:'ntp',phase:'ntp',ntp:{valid:true},config:{clockPolicy:'ntp-only'}};s.nativeState='stopped';
  o=overview(s);assert.equal(o.status,'NTP VERIFIED');assert.equal(o.offsetNs,null);assert.equal(o.p95Ns,null);assert.equal(o.domain,null);
});
test('overview never displays stale, stopped, invalid or uncertain offset/P95 as synchronized',()=>{
  const s=snap();
  s.telemetry.ageMs=6000;s.telemetry.sample.ageMs=6000;s.telemetry.fresh=false;
  let o=overview(s);assert.equal(o.status,'UNSYNCHRONIZED');assert.equal(o.offsetNs,null);assert.equal(o.p95Ns,null);
  s.telemetry.ageMs=0;s.telemetry.sample.ageMs=0;s.telemetry.fresh=true;s.telemetry.sample.valid=false;
  o=overview(s);assert.equal(o.status,'ACQUIRING');assert.equal(o.offsetNs,null);assert.equal(o.p95Ns,null);
  s.telemetry.sample.valid=true;s.state='uncertain';o=overview(s);assert.equal(o.status,'HANDOVER BLOCKED');assert.equal(o.offsetNs,null);
  s.state='stopped';s.nativeState='stopped';o=overview(s);assert.equal(o.status,'STOPPED');assert.equal(o.p95Ns,null);assert.equal(o.domainNote,'Configured · Port: STOPPED');
});
