// SPDX-License-Identifier: MIT
import {readdir} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {join} from 'node:path';
import {qualityStats,RollingMedian,addEnvelope} from './public/history-view.mjs';

export const historyDirectory='/var/lib/velvet-ptp-client';
export const historyRanges=[10,20,60,720,1440,10080];
const hourName=/^\d{4}-\d{2}-\d{2}T\d{2}\.jsonl$/;
const target=10000;
export function rangeFor(raw, now=Date.now()){
  const minutes=raw==null?10:Number(raw);
  if(!historyRanges.includes(minutes))throw Error('Unsupported history range');
  return {minutes,from:now-minutes*60000,to:now};
}

export async function* readHistory(directory,range){
  let names;
  try{names=await readdir(directory);}catch(e){if(e.code==='ENOENT')return;throw e;}
  for(const name of names.filter(n=>hourName.test(n)).sort()){
    const hour=Date.parse(name.slice(0,13)+':00:00Z');
    if(hour>range.to||hour+3600000<=range.from)continue;
    const input=createReadStream(join(directory,name),{encoding:'utf8'});
    const reader=createInterface({input,crlfDelay:Infinity});
    try{
      for await(const line of reader){
        // An in-progress final write can be incomplete. Never fabricate a sample.
        let r;try{r=JSON.parse(line);}catch{continue;}
        const time=Date.parse(r?.timestamp);
        if(!Number.isFinite(time)||time<range.from||time>range.to)continue;
        if(r.kind==='event'&&typeof r.event==='string')yield r;
        else if(r.kind==='sample'&&['ptp','system','ntp'].includes(r.source)&&(r.valid===false||Number.isFinite(r.offsetNs)))yield r;
      }
    }catch(e){if(e.code!=='ENOENT')throw e;}
    finally{reader.close();input.destroy();}
  }
}

const emptyStats=()=>({count:0,sum:0,squares:0,max:0,overTarget:0,invalid:0,absolute:[],delayCount:0,delaySum:0,delayMin:null,delayMax:null});
function addStat(a,r){
  const n=r.offsetNs,abs=Math.abs(n);a.count++;a.sum+=n;a.squares+=n*n;a.max=Math.max(a.max,abs);
  if(r.source!=='ntp'&&abs>target)a.overTarget++;
  a.absolute.push(abs);
  if(Number.isFinite(r.delayNs)){a.delayCount++;a.delaySum+=r.delayNs;a.delayMin=a.delayMin===null?r.delayNs:Math.min(a.delayMin,r.delayNs);a.delayMax=a.delayMax===null?r.delayNs:Math.max(a.delayMax,r.delayNs);}
}
function summarize(a){
  const quality=qualityStats(a.absolute);
  return {count:a.count,invalid:a.invalid,meanNs:a.count?a.sum/a.count:null,rmsNs:a.count?Math.sqrt(a.squares/a.count):null,maxNs:a.count?a.max:null,
    ...quality,overTarget:a.overTarget,delayMeanNs:a.delayCount?a.delaySum/a.delayCount:null,delayMinNs:a.delayMin,delayMaxNs:a.delayMax};
}
// Every bucket retains both extrema. A long range therefore never hides a spike.
export async function summarizeHistory(records,range){
  const step=Math.max(1000,Math.ceil((range.to-range.from)/1200/1000)*1000);
  const buckets=new Map(),stats={ptp:emptyStats(),system:emptyStats(),ntp:emptyStats()},events=[];
  let first=null,last=null;const trend={ptp:new RollingMedian(),system:new RollingMedian(),ntp:new RollingMedian()};
  for await(const r of records){
    const time=Date.parse(r.timestamp);
    if(!Number.isFinite(time)||time<range.from||time>range.to)continue;
    if(r.kind==='event'||r.kind==='sample'&&r.valid!==false&&r.source!=='ntp'&&Math.abs(r.offsetNs)>target){
      events.push(r);if(events.length>50)events.shift();
    }
    if(r.kind!=='sample'||!Object.hasOwn(stats,r.source))continue;
    if(r.valid===false||!Number.isFinite(r.offsetNs)){stats[r.source].invalid++;trend[r.source].reset();continue;}
    first=first===null?time:Math.min(first,time);last=last===null?time:Math.max(last,time);
    addStat(stats[r.source],r);
    const index=Math.min(Math.ceil((range.to-range.from)/step)-1,Math.floor((time-range.from)/step));
    let b=buckets.get(index);
    if(!b){b={timestamp:new Date(range.from+index*step).toISOString(),ptp:null,system:null,ntp:null,delay:null};buckets.set(index,b);}
    const n=r.offsetNs,identity=JSON.stringify([r.session??null,r.segment??null,r.interface??null,r.domain??null,r.timestamping??null,r.grandmaster??null,r.server??null]);
    b[r.source]=addEnvelope(b[r.source],n,time,identity,trend[r.source].add(time,n,identity));
    if(r.source==='ptp'&&Number.isFinite(r.delayNs))b.delay=addEnvelope(b.delay,r.delayNs,time,identity);
  }
  return {from:new Date(range.from).toISOString(),to:new Date(range.to).toISOString(),first:first===null?null:new Date(first).toISOString(),last:last===null?null:new Date(last).toISOString(),
    bucketMs:step,points:[...buckets.entries()].sort((a,b)=>a[0]-b[0]).map(x=>x[1]),stats:{ptp:summarize(stats.ptp),system:summarize(stats.system),ntp:summarize(stats.ntp)},events:events.reverse()};
}

export const csvHeader='timestamp,ptp_offset_ns,system_servo_offset_ns,source,delay_ns,servo_state,freq_ppb,monotonic_sec,anomaly,domain,interface,timestamping,session,event,detail,ntp_offset_ns,ntp_server,ntp_stratum,ntp_root_dispersion_ns,ntp_last_offset_ns,clock_policy\n';
function cell(v){
  if(v==null)return '';
  if(typeof v==='number'||typeof v==='boolean')return String(v);
  let s=typeof v==='string'?v:JSON.stringify(v);
  // Avoid spreadsheet formulas from unexpected textual diagnostic fields.
  if(/^[=+\-@]/.test(s))s="'"+s;
  return /[",\r\n]/.test(s)?'"'+s.replaceAll('"','""')+'"':s;
}
export function csvRow(r){return [r.timestamp,r.source==='ptp'?r.offsetNs:null,r.source==='system'?r.offsetNs:null,r.source,r.delayNs,r.servoState,r.freqPpb,r.monotonicSec,r.kind==='sample'&&r.source!=='ntp'?Math.abs(r.offsetNs)>target:null,r.domain,r.interface,r.timestamping,r.session,r.event,r.detail,r.source==='ntp'?r.offsetNs:null,r.server,r.stratum,r.rootDispersionNs,r.lastOffsetNs,r.clockPolicy].map(cell).join(',')+'\n';}
