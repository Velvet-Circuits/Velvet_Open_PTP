// SPDX-License-Identifier: MIT
// Persistent Windows archive; compatible units and ranges with the Linux client.
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import path from 'node:path';
import {qualityStats,RollingMedian,addEnvelope} from './public/history-view.mjs';

export const historyRanges=[10,20,60,720,1440,10080];
export const TARGET_NS=10000;
const HOUR=/^\d{4}-\d{2}-\d{2}T\d{2}\.jsonl$/;
const DAY_MS=86400000;
export const MAX_HOUR_BYTES=16*1024*1024;

export function rangeFor(raw,now=Date.now()){
  const minutes=raw==null?10:Number(raw);
  if(!historyRanges.includes(minutes)||!Number.isFinite(now))throw Error('Unsupported history range');
  return {minutes,from:now-minutes*60000,to:now};
}

// Only this process writes its own archive. Enqueue never waits for disk I/O.
export class HistoryArchive {
  constructor(directory,{now=Date.now,maxPending=4096,maxHourBytes=MAX_HOUR_BYTES}={}){
    this.directory=directory;this.now=now;this.maxPending=maxPending;this.maxHourBytes=maxHourBytes;
    this.queue=[];this.worker=null;this.dropped=0;this.error=null;this.lastStored=null;this.prunedHour=null;
  }
  warn(message,count=0){this.error=String(message).slice(0,240);this.dropped+=count;}
  enqueue(record){
    if(this.queue.length>=this.maxPending){this.warn('History queue full; records dropped.',1);return;}
    try{
      const timestamp=new Date(this.now()).toISOString();
      const line=JSON.stringify({...record,timestamp})+'\n';
      if(Buffer.byteLength(line)>16384){this.warn('Oversized history record dropped.',1);return;}
      this.queue.push({hour:timestamp.slice(0,13),timestamp,line});
    }catch(e){this.warn('History record rejected: '+e.message,1);return;}
    this.kick();
  }
  kick(){if(!this.worker)this.worker=this.drain().finally(()=>{this.worker=null;if(this.queue.length)this.kick();});}
  async prune(hour){
    if(this.prunedHour===hour)return;
    const cutoff=new Date(Date.parse(hour.slice(0,10)+'T00:00:00Z')-7*DAY_MS).toISOString().slice(0,10);
    for(const entry of await fs.readdir(this.directory,{withFileTypes:true})){
      if(entry.isFile()&&HOUR.test(entry.name)&&entry.name.slice(0,10)<cutoff)
        await fs.unlink(path.join(this.directory,entry.name)).catch(e=>{if(e.code!=='ENOENT')throw e;});
    }
    this.prunedHour=hour;
  }
  async drain(){
    while(this.queue.length){
      const hour=this.queue[0].hour,batch=[];
      while(batch.length<128&&this.queue[0]?.hour===hour)batch.push(this.queue.shift());
      let handle,rejected=0;
      try{
        await fs.mkdir(this.directory,{recursive:true});
        // Retention uses the current observation clock, not a stale record's hour.
        await this.prune(new Date(this.now()).toISOString().slice(0,13));
        const file=path.join(this.directory,hour+'.jsonl');
        const prior=await fs.lstat(file).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
        if(prior&&!prior.isFile())throw Error('Unexpected non-regular archive file');
        handle=await fs.open(file,'a+');
        const info=await handle.stat();
        if(!info.isFile())throw Error('Unexpected archive file');
        let size=info.size,accepted=[],separator='';
        if(size){const tail=Buffer.alloc(1);const {bytesRead}=await handle.read(tail,0,1,size-1);if(bytesRead&&tail[0]!==10){separator='\n';size++;}}
        for(const entry of batch){
          const bytes=Buffer.byteLength(entry.line);
          if(size+bytes>this.maxHourBytes){this.warn('Hourly history cap reached; records dropped.',1);rejected++;continue;}
          size+=bytes;accepted.push(entry);
        }
        // Keep each successful batch durable; a storage error never blocks ptpd.
        if(accepted.length){
          await handle.writeFile(separator+accepted.map(x=>x.line).join(''),'utf8');
          await handle.sync();
          this.lastStored=accepted.at(-1).timestamp;
        }
      }catch(e){this.warn('History storage: '+e.message,batch.length-rejected);}
      finally{if(handle)await handle.close().catch(e=>this.warn('History close: '+e.message));}
    }
  }
  async flush(){while(this.worker)await this.worker;}
  status(){return {persistent:true,pending:this.queue.length,dropped:this.dropped,error:this.error,lastStored:this.lastStored,retentionDays:7,maxHourBytes:this.maxHourBytes};}
}

// Read only archive files from the selected UTC interval; ignore partial writes.
// Native logs remain authoritative and are never deleted or imported implicitly.
export async function* readHistory(directory,range,{signal}={}){
  let entries;
  try{entries=await fs.readdir(directory,{withFileTypes:true});}catch(e){if(e.code==='ENOENT')return;throw e;}
  for(const entry of entries.filter(e=>e.isFile()&&HOUR.test(e.name)).sort((a,b)=>a.name.localeCompare(b.name))){
    if(signal?.aborted)return;
    const hour=Date.parse(entry.name.slice(0,13)+':00:00Z');
    if(!Number.isFinite(hour)||hour>range.to||hour+3600000<=range.from)continue;
    const file=path.join(directory,entry.name);
    const st=await fs.lstat(file).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if(!st?.isFile()||st.size===0)continue;
    if(st.size>MAX_HOUR_BYTES)throw Error('Archive hourly file exceeds its configured cap: '+entry.name);
    const input=createReadStream(file,{encoding:'utf8',end:st.size-1,signal});
    const reader=createInterface({input,crlfDelay:Infinity});
    try{
      for await(const line of reader){
        if(signal?.aborted)return;
        if(line.length>16384)continue;
        let r;try{r=JSON.parse(line);}catch{continue;}
        const time=Date.parse(r?.timestamp);
        if(!Number.isFinite(time)||time<range.from||time>range.to)continue;
        if(r.kind==='event'&&typeof r.event==='string')yield r;
        else if(r.kind==='sample'&&['ptp','ntp'].includes(r.source)&&typeof r.valid==='boolean')yield r;
      }
    }catch(e){if(e.code!=='ENOENT'&&e.name!=='AbortError')throw e;}
    finally{reader.close();input.destroy();}
  }
}
function emptyStats(){
  return {count:0,sum:0,squares:0,max:0,absolute:[],overTarget:0,invalid:0,delayCount:0,delaySum:0,delayMin:null,delayMax:null,freqCount:0,freqSum:0,freqMin:null,freqMax:null};
}
function addStats(s,r){
  const n=r.offsetNs,a=Math.abs(n);
  s.count++;s.sum+=n;s.squares+=n*n;s.max=Math.max(s.max,a);s.absolute.push(a);
  if(r.source!=='ntp'&&a>TARGET_NS)s.overTarget++;
  if(Number.isFinite(r.delayNs)){
    s.delayCount++;s.delaySum+=r.delayNs;s.delayMin=s.delayMin===null?r.delayNs:Math.min(s.delayMin,r.delayNs);
    s.delayMax=s.delayMax===null?r.delayNs:Math.max(s.delayMax,r.delayNs);
  }
  if(Number.isFinite(r.freqPpb)){
    s.freqCount++;s.freqSum+=r.freqPpb;s.freqMin=s.freqMin===null?r.freqPpb:Math.min(s.freqMin,r.freqPpb);
    s.freqMax=s.freqMax===null?r.freqPpb:Math.max(s.freqMax,r.freqPpb);
  }
}
function summarize(s){
  const quality=qualityStats(s.absolute);
  return {count:s.count,invalid:s.invalid,meanNs:s.count?s.sum/s.count:null,rmsNs:s.count?Math.sqrt(s.squares/s.count):null,maxNs:s.count?s.max:null,
    ...quality,overTarget:s.overTarget,delayMeanNs:s.delayCount?s.delaySum/s.delayCount:null,delayMinNs:s.delayMin,delayMaxNs:s.delayMax,
    freqMeanPpb:s.freqCount?s.freqSum/s.freqCount:null,freqMinPpb:s.freqMin,freqMaxPpb:s.freqMax};
}
// Exact statistics use original valid samples. Only chart points are downsampled.
export async function summarizeHistory(records,range){
  const step=Math.max(1000,Math.ceil((range.to-range.from)/1200/1000)*1000),buckets=new Map(),stats=emptyStats(),ntpStats=emptyStats(),events=[];
  let first=null,last=null;const ptpTrend=new RollingMedian(),ntpTrend=new RollingMedian();
  function recent(event,time){
    events.push({time,event});
    if(events.length>50){events.sort((a,b)=>a.time-b.time);events.shift();}
  }
  for await(const r of records){
    const time=Date.parse(r.timestamp);
    if(!Number.isFinite(time)||time<range.from||time>range.to)continue;
    first=first===null?time:Math.min(first,time);last=last===null?time:Math.max(last,time);
    if(r.kind==='event'){recent(r,time);continue;}
    if(r.kind!=='sample')continue;
    if(r.source==='ntp'){
      if(!r.valid||!Number.isSafeInteger(r.ntpOffsetNs)){ntpStats.invalid++;ntpTrend.reset();continue;}
      addStats(ntpStats,{offsetNs:r.ntpOffsetNs,source:'ntp'});
      const idx=Math.min(Math.ceil((range.to-range.from)/step)-1,Math.floor((time-range.from)/step));
      let b=buckets.get(idx);
      if(!b){b={timestamp:new Date(range.from+idx*step).toISOString(),ptp:null,delay:null,ntp:null,session:null,segment:null,mixedSession:false};buckets.set(idx,b);}
      if(!b.ntp){b.ntpSession=r.session??null;b.ntpMixedSession=false;}else if(b.ntpSession!==(r.session??null))b.ntpMixedSession=true;
      const identity=JSON.stringify([r.session??null,r.ntpServer??null]);
      b.ntp=addEnvelope(b.ntp,r.ntpOffsetNs,time,identity,ntpTrend.add(time,r.ntpOffsetNs,identity));continue;
    }
    if(!r.valid||!Number.isSafeInteger(r.offsetNs)||!Number.isSafeInteger(r.delayNs)||r.delayNs<=0||r.delayNs>=1e9||Math.abs(r.offsetNs)>=1e9){
      stats.invalid++;ptpTrend.reset();recent({...r,event:'invalid_ptp_sample'},time);continue;
    }
    addStats(stats,r);
    if(Math.abs(r.offsetNs)>TARGET_NS)recent({...r,event:'offset_excursion'},time);
    const index=Math.min(Math.ceil((range.to-range.from)/step)-1,Math.floor((time-range.from)/step));
    let b=buckets.get(index);
    if(!b){b={timestamp:new Date(range.from+index*step).toISOString(),ptp:null,delay:null,session:r.session??null,segment:r.segment??null,mixedSession:false};buckets.set(index,b);}
    if(!b.ptp){b.session=r.session??null;b.segment=r.segment??null;}else if(b.session!==(r.session??null)||b.segment!==(r.segment??null))b.mixedSession=true;
    const identity=JSON.stringify([r.session??null,r.segment??null,r.grandmaster??null,r.clockMode??null]);
    b.ptp=addEnvelope(b.ptp,r.offsetNs,time,identity,ptpTrend.add(time,r.offsetNs,identity));b.delay=addEnvelope(b.delay,r.delayNs,time,identity);
  }
  return {from:new Date(range.from).toISOString(),to:new Date(range.to).toISOString(),first:first===null?null:new Date(first).toISOString(),last:last===null?null:new Date(last).toISOString(),
    bucketMs:step,points:[...buckets.entries()].sort((a,b)=>a[0]-b[0]).map(x=>x[1]),stats:{ptp:summarize(stats),ntp:summarize(ntpStats)},
    events:events.sort((a,b)=>b.time-a.time).map(x=>x.event)};
}

// Same fields/units as Linux where applicable; Windows-only fields are explicit.
// Text cells are escaped against spreadsheet formula interpretation.
export const csvHeader='timestamp,ptp_offset_ns,system_servo_offset_ns,source,delay_ns,servo_state,freq_ppb,monotonic_sec,anomaly,domain,interface,timestamping,session,event,detail,ntp_offset_ns,ntp_server,ntp_stratum,ntp_root_dispersion_ns,ntp_last_offset_ns,clock_policy,valid,grandmaster,native_timestamp,clock_mode,slave_to_master_ns,master_to_slave_ns,raw_native_csv\n';
function cell(v){
  if(v==null)return '';
  if(typeof v==='number'||typeof v==='boolean')return String(v);
  let s=typeof v==='string'?v:JSON.stringify(v);
  if(/^[\s]*[=+\-@]/.test(s))s="'"+s;
  return /[",\r\n]/.test(s)?'"'+s.replaceAll('"','""')+'"':s;
}
export function csvRow(r){
  return [r.timestamp,r.kind==='sample'&&r.source==='ptp'?r.offsetNs:null,null,r.source,r.delayNs,r.servoState,r.freqPpb,r.monotonicSec,r.kind==='sample'&&r.source==='ptp'&&r.valid?Math.abs(r.offsetNs)>TARGET_NS:null,
    r.domain,r.interface,r.timestamping,r.session,r.event,r.detail,r.ntpOffsetNs,r.ntpServer,r.ntpStratum,r.ntpRootDispersionNs,null,r.clockPolicy,r.valid,r.grandmaster,r.nativeTimestamp,r.clockMode,r.slaveToMasterNs,r.masterToSlaveNs,r.rawNativeCsv].map(cell).join(',')+'\n';
}
