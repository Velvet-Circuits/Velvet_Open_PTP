// SPDX-License-Identifier: MIT
// Serialized ownership of the system-clock writer. No forced process termination.
import {isIP} from 'node:net';
import {randomUUID} from 'node:crypto';

export const POLICY_DEFAULTS=Object.freeze({clockPolicy:'ptp-only',ntpPrimary:'',ntpSecondary:'',lossSeconds:30,recoverySeconds:60,fastInitialSync:false,fastInitialThresholdMs:100});
export function normalizePeer(value){
  if(typeof value!=='string')throw Error('NTP server must be a hostname or IP address');
  const s=value.trim().toLowerCase().replace(/\.$/,'');
  if(!s)return '';
  if(s.length>253||(!isIP(s)&&!s.split('.').every(p=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p))))throw Error('Invalid NTP hostname or IP address');
  return s;
}
export function validatePolicy(c){
  if(!['ptp-only','ntp-only','ptp-ntp'].includes(c.clockPolicy))throw Error('Invalid clock policy');
  c.ntpPrimary=normalizePeer(c.ntpPrimary);c.ntpSecondary=normalizePeer(c.ntpSecondary);
  if(c.ntpSecondary&&c.ntpSecondary===c.ntpPrimary)throw Error('Use distinct NTP peers');
  if(c.clockPolicy!=='ptp-only'&&(!c.adjustClock||!c.ntpPrimary))throw Error('NTP policies require active clock adjustment and a trusted primary NTP peer');
  for(const [key,min,max] of [['lossSeconds',10,600],['recoverySeconds',15,600]])
    if(!Number.isInteger(c[key])||c[key]<min||c[key]>max)throw Error(key+' must be an integer from '+min+' to '+max);
  if(typeof c.fastInitialSync!=='boolean'||!Number.isInteger(c.fastInitialThresholdMs)||c.fastInitialThresholdMs<50||c.fastInitialThresholdMs>500)throw Error('Fast initial synchronization requires a boolean and an integer threshold of 50–500 ms');
  if(c.fastInitialSync&&(!c.adjustClock||c.clockPolicy==='ntp-only'))throw Error('Fast initial synchronization requires active PTP');
  return c;
}
const peers=c=>[c.ntpPrimary,c.ntpSecondary].filter(Boolean);
const sourcePeer=s=>{try{return normalizePeer(String(s||'').trim().replace(/,0x[0-9a-f]+$/i,''));}catch{return '';}};
const numeric=(raw,name,decimal=false)=>{
  const m=raw.match(new RegExp('^'+name+':\\s*([+-]?\\d+(?:[.,]\\d+)?)'+(decimal?'\\s*s?':'')+'(?:\\s|$|\\()','im'));
  if(!m)return null;const n=Number(m[1].replace(',','.'));return Number.isFinite(n)?n:null;
};
export function parseNtpStatus(result,config,elapsedSeconds){
  const raw=String(result?.status||''),source=String(result?.source||'').trim().slice(0,200);
  const peer=sourcePeer(source),expected=peers(config).includes(peer);
  const stratum=numeric(raw,'Stratum'),leap=numeric(raw,'Leap Indicator'),error=numeric(raw,'Last Sync Error');
  const age=numeric(raw,'Time since Last Good Sync Time',true),phase=numeric(raw,'Phase Offset',true),dispersion=numeric(raw,'Root Dispersion',true);
  const poll=Number(raw.match(/^Poll Interval:.*\((\d+)s\)/im)?.[1])||1024;
  const valid=expected&&Number.isInteger(stratum)&&stratum>=1&&stratum<=15&&leap===0&&error===0&&age!==null&&age>=0&&age<=Math.min(3600,Math.max(30,poll*2+10))&&age<=elapsedSeconds+3;
  const ns=n=>n!==null&&Number.isSafeInteger(Math.round(n*1e9))?Math.round(n*1e9):null;
  return {source,expected,stratum,leap,error,ageSeconds:age,offsetNs:valid?ns(phase):null,rootDispersionNs:valid?ns(dispersion):null,valid,
    status:valid?'NTP VERIFIED':expected?'NTP ACQUIRING / HOLDOVER':'NTP SOURCE UNVERIFIED'};
}
const rawFresh=t=>t?.fresh===true&&t.state==='slv'&&t.master&&t.sample&&t.sample.ageMs<=5000;
const PTP_ACQUIRE_LIMIT_MS=60000, PTP_FIRST_SAMPLE_MS=20000;
const fresh=t=>t?.fresh===true&&t.state==='slv'&&t.master&&t.sample?.valid===true&&t.sample.ageMs<=5000;
// Driver methods are injected in tests. startNative/stopNative promise confirmed
// process state; service actions promise confirmed service state. Every handover
// runs in one serialized operation; failures never launch a replacement writer.
export class ClockPolicy {
  constructor(driver,{clock=()=>performance.now(),record=()=>{}}={}){
    this.d=driver;this.now=clock;this.record=record;this.phase='stopped';this.writer='none';this.config=null;this.busy=null;this.cancel=false;this.ownedNtp=false;this.guardHeld=false;this.ntp=null;this.message='No automatic clock policy';this.lastNtpQuery=null;this.candidate=null;this.lastGood=null;this.activeMaster=null;this.ntpUnreadableSince=null;this.lastRetry=null;this.ntpSampleAt=null;
  }
  get active(){return this.phase!=='stopped';}
  snapshot(){return {phase:this.phase,writer:this.writer,active:this.active,windowsTimeGuard:this.guardHeld,recoveryRequired:this.recoveryRequired===true,message:this.message,config:this.config,ntp:this.ntp&&this.ntpSampleAt!==null&&this.now()-this.ntpSampleAt>15000?{...this.ntp,valid:false,offsetNs:null,status:'NTP TELEMETRY STALE'}:this.ntp,
    candidateMaster:this.candidate?.master??null,candidateSeconds:this.candidate?Math.floor((this.now()-this.candidate.since)/1000):0,
    lossSeconds:this.lossSince==null?null:Math.floor((this.now()-this.lossSince)/1000),uptimeMs:this.active&&this.startedAt!=null?Math.round(this.now()-this.startedAt):null};}
  event(event,detail){this.record({kind:'event',event,detail,session:this.id,monotonicSec:(this.now()-this.startedAt)/1000},this.config);}
  transition(phase,writer,message){this.phase=phase;this.writer=writer;this.message=message;this.event('clock_policy_transition',{phase,writer,message});}
  run(work){if(this.busy)return this.busy;this.busy=Promise.resolve().then(work).finally(()=>{this.busy=null;});return this.busy;}
  async start(c,ack){
    if(this.active||this.busy)throw Error('Clock policy already active or transitioning');
    if(ack.clock!==true||(c.clockPolicy!=='ptp-only'&&ack.ntp!==true))throw Error('Explicit PTP/NTP clock adjustment and Windows Time peer confirmation required');
    if(c.allowSharedPorts&&ack.shared!==true)throw Error('Explicit shared-port confirmation required');
    if(c.fastInitialSync&&ack.fastStep!==true)throw Error('Explicit fast initial clock step confirmation required');
    this.initialFastAvailable=c.fastInitialSync===true;this.activeFastAllowed=false;this.fastReacquisitionUsed=false;this.ptpAcquireLimitMs=PTP_ACQUIRE_LIMIT_MS;
    this.config={...c};this.ack={...ack};this.id=randomUUID();this.startedAt=this.now();this.cancel=false;this.ownedNtp=false;this.ntp=null;this.candidate=null;this.lastGood=null;this.activeMaster=null;this.lossSince=this.now();this.lastNtpQuery=null;this.ntpUnreadableSince=null;this.lastRetry=null;this.recoveryRequired=false;
    this.transition('starting','none','Checking trusted Windows Time configuration');
    return this.run(async()=>{
      try{
        if(c.clockPolicy!=='ptp-only')await this.d.service('Check',c);
        if(this.cancel)return;
        if(c.clockPolicy==='ntp-only'){await this.enterNtp();return;}
        await this.acquireGuard(true);
        this.transition('probe','none','Acquiring PTP in monitor-only mode');
        await this.tryMonitor();
      }catch(e){await this.cleanupFault(e);throw e;}
    });
  }
  async acquireGuard(running){
    this.guardHeld=true; // uncertain replies still require recovery
    const s=await this.d.service(running?'GuardAcquireRunning':'GuardAcquire',this.config);
    if(s.state!=='Stopped'||s.guarded!==true||s.ptpd?.length!==0)throw Error('Exclusive Windows Time guard not confirmed');
    this.event('windows_time_guard',{held:true,startupMode:s.startupMode});
  }
  async releaseGuard(){
    if(!this.guardHeld)return;
    const s=await this.d.service('GuardRelease',this.config);
    if(s.guarded!==false||s.ptpd?.length!==0)throw Error('Windows Time guard release not confirmed');
    this.guardHeld=false;this.event('windows_time_guard',{held:false,startupMode:s.startupMode});
  }
  fail(e){this.ntp=this.ntp?{...this.ntp,valid:false,status:'UNVERIFIED'}:null;this.transition('fault','uncertain','Handover blocked: '+String(e.message||e));}
  async cleanupFault(e){
    try{await this.d.stopNative();}catch{}
    if(this.ownedNtp){try{const s=await this.d.service('Stop',this.config);if(s.state==='Stopped')this.ownedNtp=false;}catch{}}
    try{if(this.d.native().state==='stopped')await this.releaseGuard();}catch(restore){e=Error(String(e.message||e)+'; guard recovery: '+restore.message);}
    this.fail(e);
  }
  async verifyStopped(){
    const s=await this.d.service('State',this.config);
    if(!Array.isArray(s.ptpd)||s.ptpd.length)throw Error('A ptpd process is still present');
    if(s.state!=='Stopped')throw Error('Windows Time is not confirmed stopped');
  }
  observe(t){
    if(!fresh(t)){this.candidate=null;return false;}
    const now=this.now(),id=t.sample.sequence??t.sample.timestamp;
    if(!this.candidate||this.candidate.master!==t.master||now-this.candidate.lastAt>5000)this.candidate={master:t.master,since:now,last:id,lastAt:now,count:1};
    else if(this.candidate.last!==id){this.candidate.last=id;this.candidate.lastAt=now;this.candidate.count++;}
    return this.candidate.count>=3&&now-this.candidate.since>=2000;
  }
  async tryMonitor(){
    if(this.cancel||this.config.clockPolicy==='ntp-only'||this.d.native().state!=='stopped')return;
    if(this.lastRetry!==null&&this.now()-this.lastRetry<10000)return;
    this.lastRetry=this.now();this.candidate=null;
    try{await this.d.startNative({...this.config,clockPolicy:'ptp-only',adjustClock:false,fastInitialSync:false},this.ack);}
    catch(e){
      if(this.d.native().state!=='stopped')throw e;
      this.event('ptp_monitor_unavailable',String(e.message||e));
      this.message='PTP monitor unavailable; retrying';
    }
  }
  async enterNtp(){
    this.initialFastAvailable=false;this.activeFastAllowed=false;
    await this.d.stopNative();this.candidate=null;
    await this.verifyStopped();
    if(this.cancel)return;
    this.transition('handover','none','PTP exited; starting Windows Time');
    // Mark attempted ownership before issuing the command: even a lost reply may
    // have started the service. Stop must verify restoration before another writer.
    this.ownedNtp=true;
    const s=await this.d.service('Start',this.config);
    if(s.state!=='Running'||s.guarded!==false)throw Error('Windows Time start or guard release not confirmed');
    this.guardHeld=false;
    this.ntpStarted=this.now();this.lastNtpQuery=null;this.ntpUnreadableSince=null;this.ntp=null;this.lastRetry=null;
    this.transition('ntp','ntp','Windows Time running; awaiting a verified NTP source');
    if(!this.cancel)await this.tryMonitor();
  }
  async enterPtp(master){
    await this.d.stopNative();this.candidate=null;
    if(this.ownedNtp){
      this.transition('handover','ntp','PTP recovered; stopping Windows Time');
      await this.acquireGuard(true);
      this.ownedNtp=false;this.ntp=null;
    }
    await this.verifyStopped();
    if(!this.guardHeld)throw Error('Windows Time guard not held');
    if(this.cancel)return;
    this.transition('handover','none','Windows Time stopped; starting active PTP');
    const fast=this.initialFastAvailable===true;this.initialFastAvailable=false;this.activeFastAllowed=fast;this.fastReacquisitionUsed=false;this.ptpAcquireLimitMs=PTP_ACQUIRE_LIMIT_MS;
    await this.d.startNative({...this.config,clockPolicy:'ptp-only',adjustClock:true,fastInitialSync:fast},this.ack);
    this.activeMaster=master;this.lastGood=null;this.ptpStarted=this.now();this.lossSince=null;
    this.lastRaw=null;
    this.transition('ptp-acquiring','ptp','PTP acquiring a valid path delay; clock correction gated by native engine');
  }
  async losePtp(reason){
    this.initialFastAvailable=false;this.activeFastAllowed=false;
    this.transition('handover','ptp',reason);
    await this.d.stopNative();await this.verifyStopped();
    this.lossSince=this.now();this.recoveryRequired=true;this.candidate=null;this.lastRetry=null;this.activeMaster=null;this.lastGood=null;
    this.transition('probe','none','PTP lost; holding clock until fallback timeout');
    if(!this.cancel)await this.tryMonitor();
  }
  async queryNtp(){
    if(this.lastNtpQuery!==null&&this.now()-this.lastNtpQuery<5000)return;
    this.lastNtpQuery=this.now();
    try{
      const data=await this.d.service('Status',this.config);
      if(data.state!=='Running')throw Error('Windows Time state changed');
      if(!data.status||data.queryOk!==true)throw Error('Windows Time status query failed');
      this.ntp=parseNtpStatus(data,this.config,(this.now()-this.ntpStarted)/1000);this.ntpSampleAt=this.now();
      if(this.ntp.source&&!this.ntp.expected&&!/^(Local CMOS Clock|Free-running System Clock)$/i.test(this.ntp.source)){const e=Error('Windows Time selected a source outside the approved peer list: '+this.ntp.source);e.unapproved=true;throw e;}
      this.ntpUnreadableSince=null;
      this.record({kind:'sample',source:'ntp',valid:this.ntp.valid&&this.ntp.offsetNs!==null,ntpOffsetNs:this.ntp.offsetNs,
        ntpServer:this.ntp.source,ntpStratum:this.ntp.stratum,ntpRootDispersionNs:this.ntp.rootDispersionNs,
        servoState:this.ntp.status,segment:0,session:this.id+'-ntp-'+this.ntpStarted,monotonicSec:(this.now()-this.startedAt)/1000},this.config);
      this.message=this.ntp.status;
    }catch(e){
      if(e.unapproved)throw e;
      this.ntp={...this.ntp,valid:false,offsetNs:null,status:'NTP TELEMETRY UNAVAILABLE'};
      this.ntpUnreadableSince??=this.now();
      if(this.now()-this.ntpUnreadableSince>=15000)throw e;
    }
  }
  tick(){
    if(!this.active||this.busy||this.cancel||this.phase==='fault')return Promise.resolve();
    return this.run(async()=>{
      try{
        const n=this.d.native(),s=await this.d.service('State',this.config);
        if(this.cancel)return;
        if(!Array.isArray(s.ptpd))throw Error('Process inventory unavailable');
        // A stopped process must never coexist with an unexplained ptpd PID.
        const known=n.pid!=null&&s.ptpd.length===1&&s.ptpd[0]===n.pid;
        if(s.ptpd.length&&!known)throw Error('Unexpected PTP process; automatic handover blocked');
        if(n.state==='uncertain')throw Error('PTP process exit is uncertain');
        if(!this.ownedNtp&&s.state!=='Stopped'){
          // Do not stop a service started externally. Release only our writer.
          await this.d.stopNative();throw Error('Windows Time was started externally; PTP stopped');
        }
        if(!this.ownedNtp&&s.guarded!==true){await this.d.stopNative();throw Error('Windows Time startup guard changed externally; PTP stopped');}
        if(this.ownedNtp&&s.state!=='Running')throw Error('Windows Time no longer running');
        const t=this.d.native().telemetry,now=this.now();
        if(this.phase==='ptp'||this.phase==='ptp-acquiring'){
          if(n.state==='stopped'){await this.losePtp('PTP process exited');return;}
          if(this.activeFastAllowed&&!this.fastReacquisitionUsed&&t?.fastStep?.status==='applied'){
            this.fastReacquisitionUsed=true;this.ptpStarted=now;this.ptpAcquireLimitMs=25000;this.lastRaw=now;this.lastGood=null;
            this.transition('ptp-acquiring','ptp','Initial clock step applied; reacquiring delay');
          }
          if(fresh(t)&&t.master===this.activeMaster){this.lastGood=now-t.sample.ageMs;if(this.phase==='ptp-acquiring')this.transition('ptp','ptp','PTP fresh qualified delay; disciplining clock');return;}
          if(t?.fresh&&t.state==='slv'&&t.master&&t.master!==this.activeMaster){await this.losePtp('Grandmaster changed; requalification required');return;}
          if(this.phase==='ptp-acquiring'){
            if(rawFresh(t)&&t.master===this.activeMaster)this.lastRaw=now-t.sample.ageMs;
            if(now-this.ptpStarted>=this.ptpAcquireLimitMs ||
               (this.lastRaw!==null?now-this.lastRaw>=5000||(t?.fresh&&t.state!=='slv'):now-this.ptpStarted>=PTP_FIRST_SAMPLE_MS))
              await this.losePtp('PTP acquisition timed out or master lost; releasing active writer');
          }else if(now-this.lastGood>=5000||(t?.fresh&&t.state!=='slv'))
            await this.losePtp('PTP samples absent or invalid; releasing active writer');
          return;
        }
        if(this.phase==='ntp'){
          await this.queryNtp();
          if(this.config.clockPolicy==='ntp-only')return;
          if(this.observe(t)&&now-this.candidate.since>=this.config.recoverySeconds*1000){await this.enterPtp(this.candidate.master);return;}
          if(n.state==='stopped')await this.tryMonitor();
          return;
        }
        if(this.phase==='probe'){
          const qualified=this.observe(t);
          if(qualified&&(!this.recoveryRequired||now-this.candidate.since>=this.config.recoverySeconds*1000)){await this.enterPtp(this.candidate.master);return;}
          if(this.config.clockPolicy!=='ptp-only'&&now-this.lossSince>=this.config.lossSeconds*1000){await this.enterNtp();return;}
          if(n.state==='stopped')await this.tryMonitor();
        }
      }catch(e){
        // Attempt to release only our writers. If a stop fails, retain ownership
        // and fault state. No subsequent automatic start is possible.
        await this.cleanupFault(e);
      }
    });
  }
  async stop(){
    if(!this.active)return;
    this.cancel=true;await this.busy?.catch(()=>{});
    return this.run(async()=>{
      this.transition('stopping',this.writer,'Stopping managed clock writers');
      let failure=null;
      try{await this.d.stopNative();}catch(e){failure=e;}
      if(this.ownedNtp){
        try{const s=await this.d.service('Stop',this.config);if(s.state!=='Stopped')throw Error('Windows Time stop not confirmed');this.ownedNtp=false;}
        catch(e){failure??=e;}
      }
      if(failure){this.fail(failure);throw failure;}
      try{const s=await this.d.service('State',this.config);
      if(!Array.isArray(s.ptpd)||s.ptpd.length)throw Error('PTP process still present; stop not confirmed');}
      catch(e){this.fail(e);throw e;}
      try{await this.releaseGuard();}catch(e){this.fail(e);throw e;}
      this.ntp=null;this.transition('stopped','none','Managed clock writers stopped');this.cancel=false;
    });
  }
}
