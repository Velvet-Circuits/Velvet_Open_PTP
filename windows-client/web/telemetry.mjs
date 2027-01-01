// Ingests the existing native CSV and diagnostic stream without changing ptpd.
import {qualityStats} from './public/history-view.mjs';
const QUALITY_WINDOW_MS=60000,QUALITY_MAX_GAP_MS=5000,QUALITY_MAX_SAMPLES=8192,QUALITY_MIN_SAMPLES=10;
export const MAX_POINTS = 600;
export const MAX_LINES = 300;
const states = new Set(['init','flt','dsbl','lstn','pass','uncl','slv','mst','pmst']);
const kv = line => Object.fromEntries([...line.matchAll(/([a-zA-Z0-9_]+)=([^\s;]+)/g)].map(([,k,v]) => [k, /^-?\d+(?:\.\d+)?$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : v]));

export class Telemetry {
  constructor(clock = () => performance.now(), onRecord = ()=>{}) { this.clock = clock; this.onRecord=onRecord; this.reset(); }
  emit(record){this.onRecord({...record,monotonicSec:(this.clock()-this.startedAt)/1000});}
  reset() { this.state = null; this.master = null; this.sample = null; this.history = []; this.lines = []; this.rx = null; this.timestamp = null; this.caps = []; this.lastReceive = null; this.recoveryCount = 0; this.rejectedDelayCount = 0; this.startedAt = this.clock();this.segment=0;this.lastValidAt=null;this.sequence=0;this.fastStep=null;this.resetOffsetQuality(); }
  resetOffsetQuality(){this.offsetWindow=[];this.offsetWindowStart=null;this.offsetWindowSegment=null;}
  noteOffsetQuality(now,ns){
    const last=this.offsetWindow.at(-1);
    if(!Number.isSafeInteger(ns)||!Number.isFinite(now)){this.resetOffsetQuality();return;}
    if(this.offsetWindowSegment!==this.segment||last&&(now<last.at||now-last.at>QUALITY_MAX_GAP_MS))this.resetOffsetQuality();
    while(this.offsetWindow.length&&this.offsetWindow[0].at<now-QUALITY_WINDOW_MS)this.offsetWindow.shift();
    // Never silently truncate a percentile: an unexpectedly dense stream must warm up again.
    if(this.offsetWindow.length>=QUALITY_MAX_SAMPLES)this.resetOffsetQuality();
    this.offsetWindowStart??=now;this.offsetWindowSegment=this.segment;this.offsetWindow.push({at:now,ns:Math.abs(ns)});
  }
  offsetQuality(now,fresh){
    if(!fresh||!this.offsetWindow.length||this.offsetWindowSegment!==this.segment)return null;
    const last=this.offsetWindow.at(-1).at;
    if(now<last||now-last>QUALITY_MAX_GAP_MS)return null;
    const items=this.offsetWindow.filter(x=>x.at>=now-QUALITY_WINDOW_MS&&x.at<=now),count=items.length;
    const spanMs=Math.min(QUALITY_WINDOW_MS,Math.max(0,last-this.offsetWindowStart));
    const ready=spanMs>=QUALITY_WINDOW_MS&&count>=QUALITY_MIN_SAMPLES;
    return {windowMs:QUALITY_WINDOW_MS,spanMs,count,ready,p95Ns:ready?qualityStats(items.map(x=>x.ns)).p95Ns:null};
  }
  ingest(line) {
    line = line.replace(/^\uFEFF/, '').trimEnd();
    if (!line) return;
    line = line.slice(0, 16384);
    this.lines.push(line); if (this.lines.length > MAX_LINES) this.lines.shift();
    if (line.includes('FASTSTEP ')) {
      const marker=kv(line.slice(line.indexOf('FASTSTEP ')+9));
      if(!['armed','skipped','failed','applied'].includes(marker.status)||['applied','skipped','failed'].includes(this.fastStep?.status))return;
      if(marker.status==='applied'){
        if(!Number.isSafeInteger(marker.correction_ns)||!marker.correction_ns||Math.abs(marker.correction_ns)>=1e9)return;
        this.sample=null;this.lastValidAt=null;this.segment++;this.resetOffsetQuality();
      }
      this.fastStep=marker;this.emit({kind:'event',event:'fast_initial_step',grandmaster:this.master,detail:marker});return;
    }
    if (line.includes('RXDIAG ')) { this.rx = kv(line.slice(line.indexOf('RXDIAG ')+7)); return; }
    if (line.includes('TSCLOCK ')) { this.timestamp = kv(line.slice(line.indexOf('TSCLOCK ')+8)); return; }
    if (line.includes('TSCAP ')) { this.caps.push(line.slice(line.indexOf('TSCAP '))); if (this.caps.length > 12) this.caps.shift(); return; }
    if (/reopening PTP sockets|reopening sockets|initialization failed; retrying/i.test(line)) {this.recoveryCount++;this.resetOffsetQuality();this.emit({kind:'event',event:'socket_recovery',detail:line.slice(0,1000)});}
    if (/updateDelay rejected/i.test(line)) {this.rejectedDelayCount++;this.emit({kind:'event',event:'delay_rejected',detail:line.slice(0,1000)});}
    const p = line.split(',').map(s=>s.trim());
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}:\d{1,9}$/.test(p[0]) || !states.has(p[1])) return;
    if (p[1] !== this.state || (p[2] && p[2] !== this.master)) this.sample = null;
    const previousState=this.state,previousMaster=this.master;
    this.state = p[1]; this.lastReceive = this.clock();
    if(previousState!==this.state){this.segment++;this.resetOffsetQuality();this.emit({kind:'event',event:'port_state_changed',servoState:this.state,detail:{previous:previousState,current:this.state}});}
    if (p[1] !== 'slv') { this.master = null; this.sample = null; if(previousMaster)this.emit({kind:'event',event:'grandmaster_changed',detail:{previous:previousMaster,current:null}}); return; }
    this.master = /^[a-f0-9]{16}\/[a-f0-9]{2,4}$/i.test(p[2] || '') ? p[2] : null;
    if(previousMaster!==this.master){this.segment++;this.resetOffsetQuality();this.emit({kind:'event',event:'grandmaster_changed',grandmaster:this.master,detail:{previous:previousMaster,current:this.master}});}
    if (p.length !== 8 || !p.slice(3).every(s => /^-?\d+(?:\.\d+)?$/.test(s))) return;
    const [delay,offset,sm,ms,drift] = p.slice(3).map(Number);
    if (![delay,offset,sm,ms,drift].every(Number.isFinite)) return;
    // At initialization or invalid E2E delay the engine can emit zeros; never label those a lock.
    const valid = this.master !== null && delay > 0 && delay < 1 && Math.abs(offset) < 1;
    this.sample = { sequence:++this.sequence,timestamp:p[0], delayUs:delay*1e6, offsetUs:offset*1e6, slaveToMasterUs:sm*1e6, masterToSlaveUs:ms*1e6, driftPpm:drift/1000, valid, ageMs:0, received:this.clock() };
    if(!valid||this.lastValidAt===null||this.clock()-this.lastValidAt>5000)this.segment++;
    this.lastValidAt=valid?this.clock():null;
    const ns=n=>Number.isSafeInteger(Math.round(n*1e9))?Math.round(n*1e9):null;
    if(valid)this.noteOffsetQuality(this.sample.received,ns(offset));else this.resetOffsetQuality();
    this.emit({kind:'sample',source:'ptp',valid,segment:this.segment,nativeTimestamp:p[0],grandmaster:this.master,servoState:this.state,offsetNs:ns(offset),delayNs:ns(delay),slaveToMasterNs:ns(sm),masterToSlaveNs:ns(ms),freqPpb:drift,rawNativeCsv:valid?null:line.slice(0,1000)});
    this.history.push({ elapsedMs:Math.round(this.clock()-this.startedAt), offsetUs:valid?this.sample.offsetUs:null, delayUs:valid?this.sample.delayUs:null, driftPpm:this.sample.driftPpm });
    if (this.history.length > MAX_POINTS) this.history.shift();
  }
  snapshot({running=false,adjustClock=false} = {}) {
    const now=this.clock();
    const age = this.lastReceive === null ? null : Math.max(0, Math.round(now-this.lastReceive));
    const fresh = running && age !== null && age <= 5000;
    const sample = this.sample ? {...this.sample, ageMs:Math.max(0,Math.round(now-this.sample.received))} : null;
    if (sample) delete sample.received;
    return {state:this.state, master:this.master, ageMs:age, fresh, sample, offsetQuality:this.offsetQuality(now,fresh&&this.state==='slv'&&sample?.valid&&sample.ageMs<=5000), history:this.history, rx:this.rx, timestamp:this.timestamp, caps:this.caps, fastStep:this.fastStep,recoveryCount:this.recoveryCount, rejectedDelayCount:this.rejectedDelayCount, lines:this.lines,
      quality:!running?'STOPPED':!fresh?'WAITING / STALE':this.state!=='slv'?'LISTENING':!sample?.valid||sample.ageMs>5000?'ACQUIRING':adjustClock?'DISCIPLINING':'MONITORING'};
  }
}
