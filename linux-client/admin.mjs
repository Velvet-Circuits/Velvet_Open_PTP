// SPDX-License-Identifier: MIT
import net from 'node:net';
import {access, readFile} from 'node:fs/promises';
import {parsePmc,summarize,statusOf} from './model.mjs';
const socket='/run/velvet-ptp-client-admin.sock';
const profilePath='/etc/velvet-ptp-client/profile.json';
const policyDefaults={clockPolicy:'ptp-only',ntpPrimary:'',ntpSecondary:'',ptpLossSeconds:30,ptpRecoverySeconds:60};
export const normalizeProfile=p=>Object.keys(policyDefaults).every(k=>!Object.hasOwn(p,k))?{...p,...policyDefaults}:p;
const profilesEqual=(a,b)=>a&&b&&Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>Object.hasOwn(b,k)&&a[k]===b[k]);
export async function managementAvailable(){try{await access(socket);return true;}catch{return false;}}
export function adminRequest(session,action,data){
  return new Promise(resolve=>{
    let response='',ended=false;
    const finish=(code,data)=>{if(ended)return;ended=true;client.destroy();resolve({code,data});};
    const client=net.createConnection(socket,()=>client.write(JSON.stringify({session,action,data})+'\n'));
    client.setTimeout(50000);
    client.on('timeout',()=>finish(504,{error:'Management action timed out; inspect status before retrying.'}));
    client.on('error',()=>finish(503,{error:'Local management broker unavailable.'}));
    client.on('data',chunk=>{
      response+=chunk;
      if(response.length>65536)return finish(502,{error:'Invalid management response'});
      const end=response.indexOf('\n');
      if(end>=0){try{const r=JSON.parse(response.slice(0,end));finish(r.code,r.data);}catch{finish(502,{error:'Invalid management response'});}}
    });
    client.on('end',()=>finish(502,{error:'Management response interrupted'}));
  });
}
export async function getManagedProfile(){try{return normalizeProfile(JSON.parse(await readFile(profilePath,'utf8')));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
export async function managedSnapshot(profile){
  profile=normalizeProfile(profile);
  const timestamp=new Date().toISOString();
  const empty={timestamp,mode:profile.timestamping,clockPolicy:profile.clockPolicy,clockSource:null,ntp:null,ptp:summarize({}),systemServo:null,services:[],status:'unavailable',errors:['Managed client stopped or no fresh telemetry.'],managed:true};
  let raw;try{raw=JSON.parse(await readFile('/run/velvet-ptp-client/status.json','utf8'));}catch{return empty;}
  const age=Date.now()-Date.parse(raw.timestamp);
  if(!Number.isFinite(age)||age< -1000||age>12000||!profilesEqual(raw.profile&&normalizeProfile(raw.profile),profile))return empty;
  const ptp=summarize(parsePmc(raw.pmc||''));
  const sample=raw.systemServo;
  const servoAge=Date.now()-Date.parse(sample?.timestamp);
  const systemServo=raw.servoRunning&&sample&&servoAge>=-1000&&servoAge<=10000?sample:null;
  let status=statusOf(ptp,systemServo,profile.timestamping);
  const ntpAge=Date.now()-Date.parse(raw.ntp?.timestamp),ntp=raw.clockSource==='ntp'&&ntpAge>=-1000&&ntpAge<=12000?raw.ntp:null;
  if(profile.clockPolicy==='ptp-only'){
    if(raw.softwareFreeRunning)status='Software monitor only — clock not disciplined';
    else if(profile.timestamping==='hardware'&&!profile.syncSystemClock&&ptp.tracking)status='PHC tracking — system disabled';
    else if(profile.syncSystemClock&&!raw.gmVerified)status='Grandmaster time properties unverified';
  }else if(raw.clockSource==='ntp'){
    status=ntp?.synchronized?'NTP synchronized (reported)':raw.sourceState==='ntp-holdover'?'NTP holdover — source unverified':'NTP acquiring';
  }else if(raw.clockSource!=='ptp')status=raw.sourceState==='holdover'?'Holdover — no system clock writer':'Acquiring time source';
  const ptpRequired=profile.clockPolicy==='ptp-only'||raw.clockSource==='ptp';
  const errors=[raw.error,raw.historyError,ptpRequired&&!raw.gmVerified?'Grandmaster identity, domain or time properties not yet verified.':null,ptpRequired&&profile.syncSystemClock&&profile.timestamping==='hardware'&&!systemServo?'Waiting for verified GM and a fresh system-clock servo sample.':null,
    raw.clockSource==='ntp'&&!ntp?.synchronized?'NTP source is not yet verified.':null].filter(Boolean);
  return {timestamp:raw.timestamp,mode:profile.timestamping,clockPolicy:profile.clockPolicy,clockSource:raw.clockSource??null,sourceState:raw.sourceState??null,ntp,ptp,systemServo,services:[],status,errors,managed:true};
}
