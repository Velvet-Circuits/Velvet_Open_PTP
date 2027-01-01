// SPDX-License-Identifier: MIT
// Presentation only: does not grant clock ownership or change the native servo.
// Tolerance is the existing chart's visualization target, never a lock guarantee.
import {DEFAULT_TOLERANCE_NS,TOLERANCES_NS} from './history-view.mjs';
const portNames={init:'INITIALIZING',flt:'FAULTY',dsbl:'DISABLED',lstn:'LISTENING',pass:'PASSIVE',uncl:'UNCALIBRATED',slv:'SLAVE',mst:'MASTER',pmst:'PRE-MASTER'};
const finite=Number.isFinite;
export function overview(s,tolerance=DEFAULT_TOLERANCE_NS){
  if(!TOLERANCES_NS.includes(tolerance))tolerance=DEFAULT_TOLERANCE_NS;
  const t=s.telemetry||{},p=t.sample,pol=s.policy||{},ntp=pol.ntp,managed=pol.active===true;
  const running=s.nativeState==='running',fresh=s.state==='running'&&running&&t.fresh===true&&t.state==='slv'&&p?.valid===true&&finite(p.ageMs)&&p.ageMs<=5000&&finite(p.offsetUs)&&finite(p.delayUs)&&p.delayUs>0;
  const writer=managed?pol.writer:running&&s.runConfig?.adjustClock?'ptp':'none';
  const ntpWriter=managed&&writer==='ntp';
  const activePtp=writer==='ptp'&&running&&s.runConfig?.adjustClock===true;
  const acquiring=managed&&pol.phase==='ptp-acquiring';
  const measured=!!fresh,offsetNs=measured?Math.round(p.offsetUs*1000):null;
  const q=measured?t.offsetQuality:null,p95Ns=q?.ready===true&&finite(q.p95Ns)&&q.p95Ns>=0?q.p95Ns:null;
  const tone=n=>!activePtp||!finite(n)?'':Math.abs(n)<=tolerance?'good':'warn';
  let status='UNSYNCHRONIZED',statusTone='warn',source='No managed clock writer',sourceTone='warn';
  if(s.state==='uncertain'||pol.phase==='fault'){status='HANDOVER BLOCKED';statusTone='bad';source='Clock ownership uncertain';sourceTone='bad';}
  else if(s.state==='stopped'){status='STOPPED';statusTone='';sourceTone='';}
  else if(s.state==='stopping'){status='STOPPING';source=writer==='ntp'?'NTP · system writer':writer==='ptp'?'PTP · system writer':'No managed clock writer';}
  else if(s.state==='starting'){status='ACQUIRING';source=writer==='ntp'?'NTP · system writer':writer==='ptp'?'PTP · system writer':'No managed clock writer';}
  else if(ntpWriter){status=ntp?.valid===true?'NTP VERIFIED':ntp?.status||'NTP ACQUIRING';statusTone=ntp?.valid===true?'good':'warn';source='NTP · system writer';sourceTone=statusTone;}
  else if(activePtp){
    source='PTP · system writer';sourceTone=fresh&&!acquiring?'good':'warn';
    if(acquiring||t.fresh&&t.state==='slv'&&!fresh)status='ACQUIRING';
    else if(fresh){status=Math.abs(offsetNs)<=tolerance?'WITHIN TARGET (reported)':'OUTSIDE TARGET (reported)';statusTone=Math.abs(offsetNs)<=tolerance?'good':'warn';}
    else if(!t.fresh&&t.ageMs!=null)status='UNSYNCHRONIZED';
    else status='ACQUIRING';
  } else if(managed&&pol.phase==='probe'){
    status=pol.recoveryRequired?'HOLDOVER':'ACQUIRING';source=pol.recoveryRequired?'No managed writer · holdover':'No managed clock writer';
  } else if(running){status=fresh?'MONITORING':t.fresh?'ACQUIRING':'UNSYNCHRONIZED';source='PTP · monitor only';}
  const port=running?(t.fresh?(portNames[t.state]||'WAITING'):'STALE / WAITING'):s.nativeState==='stopping'?'STOPPING':s.nativeState==='starting'?'INITIALIZING':'STOPPED';
  const domain=running?s.runConfig?.domain:managed&&pol.config?.clockPolicy==='ntp-only'?null:s.config?.clockPolicy==='ntp-only'?null:s.config?.domain;
  const domainNote=running?'Port: '+port:domain!=null?'Configured · Port: '+port:'Port: '+port;
  const ptpNote=ntpWriter?'PTP monitor estimate · NTP writes':activePtp?'PTP engine estimate · software timestamping':'PTP monitor estimate · software timestamping';
  const offsetNote=measured?ptpNote:t.ageMs>5000||p?.ageMs>5000?'No fresh PTP sample':'Awaiting valid PTP path delay';
  const p95Note=!measured?'Awaiting valid PTP samples':p95Ns!==null?`Last 60 s · ${q.count} valid PTP samples`:`Collecting 60 s · ${q?.count??0} valid PTP samples (${Math.floor((q?.spanMs??0)/1000)} s)`;
  return {fresh:measured,offsetNs,p95Ns,delayUs:measured?p.delayUs:null,offsetTone:tone(offsetNs),p95Tone:tone(p95Ns),offsetNote,p95Note,domain,domainNote,port,status,statusTone,source,sourceTone,
    sampleNote:running&&t.fresh&&p&&finite(p.ageMs)&&p.ageMs<=5000?`Last PTP sample ${(p.ageMs/1000).toFixed(1)} s ago`:ntpWriter&&ntp?.valid===true?'Windows Time · trusted NTP source':running&&t.fresh?'Awaiting PTP sample':'No fresh PTP telemetry'};
}
