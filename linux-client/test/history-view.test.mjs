// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {qualityStats,RollingMedian,addEnvelope,chartBounds,scaleText,drawHistoryChart} from '../public/history-view.mjs';
import {summarizeHistory,rangeFor} from '../history.mjs';

test('absolute percentiles and inclusive tolerance use every original sample',()=>{
  const q=qualityStats([500000,10001,0,10000,5000,900000]);
  assert.equal(q.medianAbsNs,10000.5);
  assert.equal(q.p95Ns,900000);assert.equal(q.p99Ns,900000);
  assert.equal(q.withinNs[10000],3);assert.equal(q.withinNs[500000],5);
  assert.equal(qualityStats([]).p95Ns,null);
});
test('signed rolling median resets across time gaps, identities, invalid values and reversed timestamps',()=>{
  const m=new RollingMedian();
  for(let i=0;i<60;i++)assert.equal(m.add(i*1000,-1000,'A').ns,null);
  assert.equal(m.add(60000,1000000,'A').ns,-1000);
  assert.equal(m.add(61000,100,'B').ns,null);
  assert.equal(m.add(80000,100,'B').ns,null);
  assert.equal(m.add(79000,100,'B').ns,null);
  assert.equal(m.add(80000,NaN,'B').ns,null);
  assert.equal(m.add(81000,100,'B').ns,null);
});
test('bucket retains both extrema, signed peak, and continuity metadata',()=>{
  let v=addEnvelope(null,20,1000,'A',{ns:3,epoch:1});
  v=addEnvelope(v,-100,2000,'A',{ns:4,epoch:1});
  v=addEnvelope(v,80,3000,'A',{ns:5,epoch:1});
  assert.deepEqual([v.minNs,v.maxNs,v.offsetNs,v.count,v.trendNs],[-100,80,-100,3,5]);
  v=addEnvelope(v,0,4000,'B');assert.equal(v.mixedSession,true);
  assert.deepEqual(chartBounds([{ptp:v}],'ptp',50000),[-50000,50000]);
  assert.deepEqual(chartBounds([{ptp:v}],'ptp',0),[-1000,1000]);
});
test('summary preserves precise statistics, original median and separate NTP',async()=>{
  const now=Date.parse('2027-01-01T12:00:00Z'),range=rangeFor(10,now),start=now-120000;
  const records=Array.from({length:61},(_,i)=>({kind:'sample',source:'ptp',valid:true,timestamp:new Date(start+i*1000).toISOString(),offsetNs:i===60?900000:-5000,delayNs:37000,session:'A',segment:1}));
  records.push({kind:'sample',source:'ntp',valid:true,timestamp:new Date(start+61000).toISOString(),offsetNs:123456,ntpOffsetNs:123456,session:'A'});
  const data=await summarizeHistory(records,range),s=data.stats.ptp;
  assert.equal(s.count,61);assert.equal(s.medianAbsNs,5000);assert.equal(s.maxNs,900000);
  assert.equal(s.withinNs[10000],60);assert.equal(s.p95Ns,5000);assert.equal(s.p99Ns,900000);
  assert.equal(data.stats.ntp.count,1);assert.equal(data.stats.ntp.maxNs,123456);
  assert.equal(data.points.filter(p=>p.ptp).at(-1).ptp.trendNs,-5000);
  assert.match(scaleText(data,'ptp',500000),/1 sample outside scale/);
  const calls=[],ctx=new Proxy({}, {get:(target,key)=>target[key]??((...args)=>calls.push([key,...args])),set:(target,key,value)=>(target[key]=value,true)});
  const canvas={getBoundingClientRect:()=>({width:800,height:220}),getContext:()=>ctx};
  drawHistoryChart(canvas,data,'ptp',{scale:500000,tolerance:10000,trend:true});
  assert.ok(calls.some(c=>c[0]==='clip'));assert.ok(calls.some(c=>c[0]==='fill'));
  assert.equal(data.stats.ptp.maxNs,900000);
  drawHistoryChart(canvas,null,'ptp');assert.ok(calls.some(c=>c[0]==='fillText'&&c[1]==='No valid samples in this interval'));
});
