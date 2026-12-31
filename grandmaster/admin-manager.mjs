import { execFile } from 'node:child_process';
import { lstat, readFile, writeFile, rename, mkdtemp, rm, rmdir, unlink } from 'node:fs/promises';
import { posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { settingsFromEnv, parsePtpConfig, parsePmc, discoverInterfaces } from './monitor.mjs';
import { PTP_FIELDS, inspectPtp, updatePtp, makeNtpSources, parseManagedNtp, revision } from './admin-model.mjs';
import { MANAGED_CONFIG,MANAGED_UNIT,PROFILE_FIELDS,parseManaged,editManaged,TRANSPORTS,DELAYS } from './managed-model.mjs';
import { managedMasterReady,managedVerificationArgs } from './managed-engine.mjs';

const NTP_CONFIG='/etc/chrony/chrony.conf', NTP_FILE='/etc/chrony/sources.d/velvet-open-ptp.sources', BACKUP='/var/lib/velvet-open-ptp-admin/last-backup.json';
const {dirname,resolve,basename,join}=posix;
const run=(file,args,timeout=15000)=>new Promise(resolve=>execFile(file,args,{timeout,maxBuffer:128*1024,encoding:'utf8',env:{...process.env,LANG:'C',LC_ALL:'C'}},(error,stdout)=>resolve({ok:!error,stdout:stdout||''})));
async function rootDir(path) {
  for (let p=path;;p=dirname(p)) {
    const s=await lstat(p); if (!s.isDirectory() || s.uid!==0 || (s.mode&0o022)) throw Error('Configuration directory is not exclusively root-controlled.');
    if (p===dirname(p)) break;
  }
}
async function readRootFile(path, optional=false) {
  await rootDir(dirname(path));
  try {
    const s=await lstat(path);
    if (!s.isFile() || s.uid!==0 || s.gid!==0 || (s.mode&0o022) || s.size>(path===BACKUP?1024*1024:64*1024)) throw Error(`File is not a supported root-owned regular file: ${basename(path)}`);
    return {text:await readFile(path,'utf8'),mode:s.mode&0o777};
  } catch(e) { if (optional && e.code==='ENOENT') return {text:null,mode:0o644}; throw e; }
}
async function replaceRootFile(path, text, mode) {
  await rootDir(dirname(path));
  if (text===null) { await unlink(path).catch(e=>{if(e.code!=='ENOENT')throw e;}); return; }
  const dir=await mkdtemp(join(dirname(path),'.velvet-'));
  const temp=join(dir,'new');
  try { await writeFile(temp,text,{mode,flag:'wx'}); await rename(temp,path); }
  finally { await rm(temp,{force:true}); await rmdir(dir); }
}

export function createAdminManager({ settings=settingsFromEnv(), command=run, read=readRootFile, replace=replaceRootFile, checkDir=rootDir, delay=sleep, scan=discoverInterfaces }={}) {
  const path=resolve(settings.configPath);
  const unit=settings.service;
  if (!/^\/etc\/linuxptp\/[A-Za-z0-9_.-]+\.conf$/.test(path) || !/^[\w.@-]+\.service$/.test(unit) || unit.startsWith('velvet-open-ptp')) throw Error('Unsupported Grandmaster configuration path or service.');
  const managed=path===MANAGED_CONFIG&&unit===MANAGED_UNIT;
  if((path===MANAGED_CONFIG||unit===MANAGED_UNIT)&&!managed)throw Error('Managed configuration and service must be used together.');
  if(managed&&(settings.domainOverride!==undefined||settings.socketOverride||settings.interfaceOverride))throw Error('Remove dashboard PTP overrides from the managed installation.');
  let busy=false;
  async function getCurrent() {
    const ptp=await read(path);
    let ntp={text:null,mode:0o644}, ntpAvailable=false, ntpReason='Chrony source directory is not configured.', rows=[];
    try { const config=await read(NTP_CONFIG); if (!config.text.split(/\r?\n/).some(line=>line.split('#')[0].trim().split(/\s+/)[0]==='sourcedir' && line.split('#')[0].trim().split(/\s+/).slice(1).includes(dirname(NTP_FILE)))) throw Error(ntpReason);
      await checkDir(dirname(NTP_FILE)); ntp=await read(NTP_FILE,true); rows=parseManagedNtp(ntp.text); ntpAvailable=true; ntpReason='';
    } catch(e) { ntpReason=e.message; }
    return {ptp,ntp,ntpAvailable,ntpReason,rows,revision:revision(ptp.text,ntp.text,ntpAvailable)};
  }
  async function readBackup() { try { const f=await read(BACKUP,true); return f.text ? JSON.parse(f.text) : null; } catch { return null; } }
  async function status() {
    const c=await getCurrent(), p=inspectPtp(c.ptp.text), g=parsePtpConfig(c.ptp.text);
    const backup=await readBackup();
    const profile=managed?parseManaged(c.ptp.text):null;
    const interfaces=managed?await scan().catch(()=>[]):[];
    return {revision:c.revision,ptp:p.values,editable:p.editable,limits:Object.fromEntries(Object.entries(PTP_FIELDS).map(([k,[min,max]])=>[k,{min,max}])),engineMode:managed?'managed':'adopted',profile:profile?Object.fromEntries(PROFILE_FIELDS.map(k=>[k,profile[k]])):null,interfaces,transports:TRANSPORTS,delayMechanisms:DELAYS,domain:g.global.domainNumber,interface:g.ports.map(p=>p.name).join(', '),transport:g.global.network_transport,delayMechanism:g.global.delay_mechanism,ntpAvailable:c.ntpAvailable,ntpReason:c.ntpReason,ntp:c.rows,unit,rollbackAvailable:!!backup && backup.afterRevision===c.revision,backupAt:backup?.createdAt??null};
  }
  function plan(c,body) {
    if (!body || body.revision!==c.revision) throw Error('Configuration changed. Reload before continuing.');
    if (Object.keys(body).some(k=>!['revision','ptp','ntp','confirm',...(managed?['profile']:[])].includes(k))) throw Error('Unexpected request fields.');
    const newPtp=managed?editManaged(c.ptp.text,body.ptp??{},body.profile??{}):updatePtp(c.ptp.text,body.ptp??{});
    if (body.ntp!==undefined && !c.ntpAvailable) throw Error('Managed NTP sources are unavailable.');
    const rendered=body.ntp===undefined?c.ntp.text:makeNtpSources(body.ntp);
    const newNtp=body.ntp!==undefined && body.ntp.length===0 && c.ntp.text===null ? null : rendered;
    const ptpChanged=newPtp!==c.ptp.text, ntpChanged=newNtp!==c.ntp.text;
    const before=managed?parseManaged(c.ptp.text):inspectPtp(c.ptp.text).values, after=managed?parseManaged(newPtp):inspectPtp(newPtp).values;
    const changes=Object.keys(before).filter(k=>before[k]!==after[k]).map(k=>({field:k,before:before[k],after:after[k]}));
    return {newPtp,newNtp,ptpChanged,ntpChanged,changes};
  }
  async function checkManagedNic(config){if(!managed)return;const v=parseManaged(config),rows=await scan();if(!rows.some(r=>r.name===v.interface&&r.link==='up'&&r.available&&r.hardwareTimestamping&&r.phcDevice))throw Error('The selected network interface is not up with a usable hardware PTP clock.');}
  async function clockRunning(){const active=await command('/usr/bin/systemctl',['is-active','--quiet',unit],3000);if(active.ok)return true;if(!managed)throw Error('Start the adopted Grandmaster before applying PTP changes.');const state=await command('/usr/bin/systemctl',['show','--property=ActiveState','--value',unit],3000);if(state.ok&&['inactive','failed'].includes(state.stdout.trim()))return false;throw Error('Managed engine is starting or stopping; wait before changing the profile.');}
  async function preview(body) { const c=await getCurrent(), p=plan(c,body);if(p.ptpChanged)await checkManagedNic(p.newPtp);const running=p.ptpChanged&&managed?await clockRunning():true;return {changes:p.changes,ptpChanged:p.ptpChanged,ptpRestart:p.ptpChanged&&running,ntpReload:p.ntpChanged,ntpBefore:c.rows,ntpAfter:p.ntpChanged?parseManagedNtp(p.newNtp):c.rows}; }
  async function restartAndCheck(config,changedKeys) {
    const restart=await command('/usr/bin/systemctl',['restart',unit],managed?210000:30000); if (!restart.ok) throw Error('PTP service restart failed.');
    const g=parsePtpConfig(config).global;
    const domain=Number(settings.domainOverride??g.domainNumber), transport=Number(g.transportSpecific??0), socket=settings.socketOverride||g.uds_ro_address;
    if (!Number.isInteger(domain)||domain<0||domain>255||!Number.isInteger(transport)||transport<0||transport>255||typeof socket!=='string'||!socket.startsWith('/')||socket.length>95||['/run/ptp4l','/var/run/ptp4l'].includes(socket)) throw Error('Unsupported PTP management parameters.');
    // Managed validation is root-only and uses a fixed GET allowlist, including
    // PORT_PROPERTIES_NP which LinuxPTP refuses on its read-only UDS.
    const managedProfile=managed?parseManaged(config):null;
    for (let n=0;n<6;n++) {
      const active=await command('/usr/bin/systemctl',['is-active','--quiet',unit],3000);
      const pmc=await command('/usr/sbin/pmc',managedProfile?managedVerificationArgs(managedProfile):['-u','-b','0','-d',String(domain),...(transport?['-t',transport.toString(16)]:[]),'-s',socket,'GET DEFAULT_DATA_SET','GET PORT_DATA_SET'],3000);
      const datasets=parsePmc(pmc.stdout),ports=(datasets.PORT_DATA_SET||[]).filter(p=>['MASTER','SERVER'].includes(p.fields.portState)&&!p.identity.endsWith('-0'));
      const defaults=datasets.DEFAULT_DATA_SET?.[0]?.fields||{},expected=inspectPtp(config).values;
      const matches=changedKeys.every(key=>key==='priority1'||key==='priority2'?String(expected[key])===defaults[key]:ports.every(p=>String(expected[key])===p.fields[key]));
      if(active.ok&&pmc.ok&&ports.length&&matches&&(!managedProfile||managedMasterReady(pmc.stdout,managedProfile))) return;
      if(n<5)await delay(1000);
    }
    throw Error('PTP service did not report MASTER with the requested live values after restart.');
  }
  async function reloadNtp() { const result=await command('/usr/bin/chronyc',['reload','sources'],8000); if(!result.ok||!/^200\s+OK/m.test(result.stdout)) throw Error('Chrony source reload failed.'); }
  async function transaction(c,p) {
    if(!p.ptpChanged&&!p.ntpChanged)return {ok:true,message:'No changes to apply.'};
    if(p.ptpChanged)await checkManagedNic(p.newPtp);
    const running=p.ptpChanged?await clockRunning():false;
    const backup={createdAt:new Date().toISOString(),before:{ptp:c.ptp,ntp:c.ntp},afterRevision:null,ptpChanged:p.ptpChanged,ntpChanged:p.ntpChanged};
    await replace(BACKUP,JSON.stringify(backup),0o600);
    const changedKeys=p.ptpChanged?Object.keys(PTP_FIELDS).filter(key=>inspectPtp(c.ptp.text).values[key]!==inspectPtp(p.newPtp).values[key]):[];
    let wrotePtp=false,wroteNtp=false;
    try {
      if(p.ptpChanged){await replace(path,p.newPtp,c.ptp.mode);wrotePtp=true;if(running)await restartAndCheck(p.newPtp,changedKeys);}
      if(p.ntpChanged){await replace(NTP_FILE,p.newNtp,c.ntp.mode);wroteNtp=true;await reloadNtp();}
      const after=await getCurrent(); if(after.ptp.text!==p.newPtp||after.ntp.text!==p.newNtp||(p.ntpChanged&&!after.ntpAvailable))throw Error('Configuration changed during application.');backup.afterRevision=after.revision;
      await replace(BACKUP,JSON.stringify(backup),0o600);
      return {ok:true,message:p.ptpChanged&&!running?'Configuration saved. The managed engine remains stopped; start it when ready.':'Configuration applied. Check live synchronization in Overview.'};
    } catch(e) {
      const errors=[];
      if(wroteNtp){try{const current=await read(NTP_FILE,true);if(current.text!==p.newNtp)throw Error('Concurrent modification');await replace(NTP_FILE,c.ntp.text,c.ntp.mode);await reloadNtp();}catch{errors.push('Chrony rollback failed or external edit detected');}}
      if(wrotePtp){try{const current=await read(path);if(current.text!==p.newPtp)throw Error('Concurrent modification');await replace(path,c.ptp.text,c.ptp.mode);if(running)await restartAndCheck(c.ptp.text,changedKeys);}catch{errors.push('PTP rollback failed or external edit detected');}}
      throw Error(`${e.message} ${errors.length?errors.join('; ')+'. Inspect services immediately.':'Previous configuration restored (if modified).'}`);
    }
  }
  async function exclusive(fn){if(busy)throw Error('Another management operation is in progress.');busy=true;try{return await fn();}finally{busy=false;}}
  return {status,preview,apply:body=>exclusive(async()=>{if(body?.confirm!==true)throw Error('Explicit confirmation required.');const c=await getCurrent();return transaction(c,plan(c,body));}),
    rollback:body=>exclusive(async()=>{if(body?.confirm!==true)throw Error('Explicit confirmation required.');const c=await getCurrent(),b=await readBackup();if(!b||b.afterRevision!==c.revision||body.revision!==c.revision)throw Error('Backup unavailable or configuration changed.');return transaction(c,{newPtp:b.before.ptp.text,newNtp:b.before.ntp.text,ptpChanged:b.ptpChanged,ntpChanged:b.ntpChanged});}),
    service:body=>exclusive(async()=>{if(body?.confirm!==true||!['start','stop','restart'].includes(body.action)||Object.keys(body).some(k=>!['action','confirm'].includes(k)))throw Error('Unsupported or unconfirmed service action.');
      const result=await command('/usr/bin/systemctl',[body.action,unit],managed?210000:30000);if(!result.ok)throw Error('Grandmaster service operation failed. Check systemd journal.');return {ok:true,message:`Grandmaster ${body.action} command completed. Check live port state in Overview.`};})};
}
