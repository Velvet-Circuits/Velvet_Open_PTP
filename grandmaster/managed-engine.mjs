import {execFile,spawn} from 'node:child_process';
import {readFile,lstat,writeFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseHardware,parsePmc,parseTracking,parsePhcSamples} from './monitor.mjs';
import {MANAGED_CONFIG,parseManaged,validateManaged,phcArgs,ptpArgs} from './managed-model.mjs';

const RUN_ENV={...process.env,LANG:'C',LC_ALL:'C'};
const LEAP_REVIEW='/var/lib/velvet-ptp-grandmaster/leap-review.json';
const run=(file,args,timeout,signal)=>new Promise(resolve=>execFile(file,args,{timeout,signal,encoding:'utf8',maxBuffer:128*1024,env:RUN_ENV},(error,stdout,stderr)=>resolve({ok:!error,stdout:stdout||'',stderr:stderr||'',errorCode:error?.code})));
const abortPromise=signal=>new Promise((_,reject)=>{if(signal.aborted)reject(Error('Engine stopping.'));else signal.addEventListener('abort',()=>reject(Error('Engine stopping.')),{once:true});});
const childFailure=child=>child.finished.then(detail=>{throw Error(`${child.name} exited (${detail}).`);});

// Testable lifecycle: PTP is never started until the source and local PHC
// have passed preflight, and it is stopped whenever the servo exits.
export async function superviseManaged(values,deps,externalSignal){
  const internal=new AbortController();const signal=externalSignal?AbortSignal.any([externalSignal,internal.signal]):internal.signal;
  const cancelled=abortPromise(signal);let phc=null,ptp=null;cancelled.catch(()=>{});
  try{
    await Promise.race([deps.preflight(values,signal),cancelled]);
    phc=deps.startPhc(values);
    const phcExit=childFailure(phc);phcExit.catch(()=>{});
    await Promise.race([deps.waitPhc(phc,signal),phcExit,cancelled]);
    ptp=deps.startPtp(values);
    const ptpExit=childFailure(ptp);ptpExit.catch(()=>{});
    await Promise.race([deps.waitMaster(values,signal),phcExit,ptpExit,cancelled]);
    await Promise.race([deps.notifyReady(signal),phcExit,ptpExit,cancelled]);
    await Promise.race([deps.health(phc,signal),phcExit,ptpExit,cancelled]);
  }catch(e){if(!externalSignal?.aborted)throw e;}
  finally{
    internal.abort();
    // Close the network clock before stopping the hardware-clock servo.
    try{if(ptp)await ptp.stop();}finally{if(phc)await phc.stop();}
  }
}
function spawnClock(name,file,args){
  const child=spawn(file,args,{stdio:['ignore','pipe','inherit'],env:RUN_ENV});
  let exit=false,lastSample=null,lastSampleAt=0;
  const finished=new Promise(resolve=>{child.once('error',e=>{exit=true;resolve(e.code||'spawn error');});child.once('exit',(code,signal)=>{exit=true;resolve(signal??String(code));});});
  const reader=createInterface({input:child.stdout});
  reader.on('line',line=>{
    // Prefixing preserves PHC parsing even when stdout is relayed by this supervisor.
    console.log(`${name}[${child.pid||0}]: ${line}`);
    if(name==='phc2sys'){
      const sample=parsePhcSamples(`${new Date().toISOString()} ${name}[${child.pid||0}]: ${line}`)[0];
      if(sample){lastSample=sample;lastSampleAt=performance.now();}
    }
  });
  return {name,finished,get sample(){return lastSample;},get age(){return lastSampleAt?performance.now()-lastSampleAt:Infinity;},async stop(){if(exit)return;child.kill('SIGTERM');await Promise.race([finished,delay(4000)]);if(!exit){child.kill('SIGKILL');await Promise.race([finished,delay(1000)]);}}};
}
const rms=sample=>sample?.kind==='summary'?sample.rmsNs:Math.abs(sample?.offsetNs??Infinity);
const max=sample=>sample?.kind==='summary'?sample.maxNs:Math.abs(sample?.offsetNs??Infinity);
export function phcStartupReady(sample,iface){return sample?.clock===iface&&Number.isFinite(rms(sample))&&rms(sample)<=10000&&max(sample)<=50000;}
export function managedMasterProblem(stdout,v,requireFlags=true){
  const data=parsePmc(stdout),d=data.DEFAULT_DATA_SET?.[0]?.fields,t=data.TIME_PROPERTIES_DATA_SET?.[0]?.fields;
  const ports=(data.PORT_DATA_SET||[]).filter(p=>['MASTER','SERVER'].includes(p.fields.portState)&&!p.identity.endsWith('-0'));
  if(!d)return 'No DEFAULT_DATA_SET response.';
  const expected={domainNumber:v.domain,priority1:v.priority1,priority2:v.priority2,clockClass:248,clockAccuracy:0xfe,offsetScaledLogVariance:0xffff};
  for(const [key,value] of Object.entries(expected))if(Number(d[key])!==value)return `DEFAULT_DATA_SET: ${key} differs from the profile.`;
  if(!ports.length)return 'No physical MASTER/SERVER port in PORT_DATA_SET.';
  const matching=ports.filter(p=>Number(p.fields.delayMechanism)===(v.delayMechanism==='E2E'?1:2)&&Number(p.fields.logSyncInterval)===v.logSyncInterval&&Number(p.fields.logAnnounceInterval)===v.logAnnounceInterval&&Number(p.fields.logMinDelayReqInterval)===v.logMinDelayReqInterval);
  if(!matching.length)return 'PORT_DATA_SET: delay mechanism or message intervals differ from the profile.';
  if(!data.PORT_PROPERTIES_NP?.length)return 'No PORT_PROPERTIES_NP response; LinuxPTP requires the local read-write management socket for this GET.';
  if(!matching.some(p=>data.PORT_PROPERTIES_NP.some(prop=>(prop.fields.portIdentity||prop.identity)===(p.fields.portIdentity||p.identity)&&prop.fields.interface===v.interface)))return 'PORT_PROPERTIES_NP: MASTER/SERVER port identity or interface differs from the profile.';
  if(!requireFlags)return null;
  if(!t)return 'No TIME_PROPERTIES_DATA_SET response.';
  if(Number(t.currentUtcOffset)!==v.utcOffset)return 'TIME_PROPERTIES_DATA_SET: UTC offset differs from the profile.';
  for(const [key,value] of Object.entries({currentUtcOffsetValid:'1',ptpTimescale:'1',leap61:'0',leap59:'0',timeTraceable:'0',frequencyTraceable:'0'}))if(t[key]!==value)return `TIME_PROPERTIES_DATA_SET: unexpected ${key}.`;
  if(Number(t.timeSource)!==0x50)return 'TIME_PROPERTIES_DATA_SET: timeSource is not NTP (0x50).';
  return null;
}
export const managedMasterReady=(stdout,v,requireFlags=true)=>managedMasterProblem(stdout,v,requireFlags)===null;
export const grandmasterSettingsCommand=v=>`SET GRANDMASTER_SETTINGS_NP clockClass 248 clockAccuracy 0xfe offsetScaledLogVariance 0xffff currentUtcOffset ${validateManaged(v).utcOffset} leap61 0 leap59 0 currentUtcOffsetValid 1 ptpTimescale 1 timeTraceable 0 frequencyTraceable 0 timeSource 0x50`;
// Only privileged verification paths use this fixed list of GET commands.
// LinuxPTP does not answer PORT_PROPERTIES_NP on its read-only UDS.
export const managedVerificationArgs=v=>['-u','-b','0','-d',String(validateManaged(v).domain),'-s','/var/run/ptp4l','GET DEFAULT_DATA_SET','GET PORT_DATA_SET','GET PORT_PROPERTIES_NP','GET TIME_PROPERTIES_DATA_SET'];
// Since chrony 4.8, a distro may configure chronyc to drop root automatically.
// Fixed local monitoring commands do not need CAP_SETUID/CAP_SETGID or the
// privileged chronyd Unix socket. Older versions do not recognize -u.
export function chronyMonitorArgs(version,action){
  const m=String(version).match(/\bversion\s+(\d+)\.(\d+)/i);
  if(!m)throw Error('Could not determine chronyc version.');
  const modern=Number(m[1])>4||(Number(m[1])===4&&Number(m[2])>=8);
  const monitoring=action==='tracking'?['tracking']:action==='waitsync'?['waitsync','30','0.001','0','2']:null;
  if(!monitoring)throw Error('Unsupported Chrony monitoring action.');
  return [...(modern?['-u','root']:[]),'-h','127.0.0.1','-n',...monitoring];
}
const commandProblem=r=>String(r.stderr||r.stdout||r.errorCode||'no response').trim().replace(/\s+/g,' ').slice(0,240);
export function createChronyMonitor(command=run){
  let version=null;
  async function query(action,signal){
    if(!version){const r=await command('/usr/bin/chronyc',['-v'],5000,signal);if(!r.ok)throw Error(`chronyc version check failed: ${commandProblem(r)}`);version=r.stdout;}
    return command('/usr/bin/chronyc',chronyMonitorArgs(version,action),action==='waitsync'?65000:5000,signal);
  }
  return {query,async readiness(signal){
    const sync=await query('waitsync',signal),tracking=await query('tracking',signal),leap=tracking.ok?parseTracking(tracking.stdout).leap:null;
    const problem=!tracking.ok?`chronyc tracking failed: ${commandProblem(tracking)}`:leap!=='Normal'?`Chrony leap status: ${leap??'unavailable'}.`:!sync.ok?`chronyc waitsync failed: ${commandProblem(sync)}`:null;
    return {problem,leap};
  }};
}
export function linuxDeps(){
  let activeInterface=null,activeOffset=null;const chrony=createChronyMonitor();
  async function checkLeapReview(){try{await lstat(LEAP_REVIEW);throw Error('A previous leap event requires manual TAI–UTC review before PTP can start.');}catch(e){if(e.code!=='ENOENT')throw e;}}
  async function inhibitLeap(leap){try{await writeFile(LEAP_REVIEW,JSON.stringify({detectedAt:new Date().toISOString(),leap,previousUtcOffset:activeOffset})+'\n',{mode:0o600,flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}throw Error('Leap event pending; PTP stopped until manual TAI–UTC review.');}
  return {
    async preflight(v,signal){
      activeInterface=v.interface;activeOffset=v.utcOffset;await checkLeapReview();
      const processes=await run('/usr/bin/ps',['-eo','comm='],3000,signal);
      if(!processes.ok||processes.stdout.split(/\r?\n/).some(x=>['ptp4l','phc2sys'].includes(x.trim())))throw Error('Another LinuxPTP clock process is running. Stop it explicitly before starting the managed engine.');
      const link=(await readFile(`/sys/class/net/${v.interface}/operstate`,'utf8')).trim();
      const r=await run('/usr/sbin/ethtool',['-T',v.interface],5000,signal),h=parseHardware(r.stdout);
      if(link!=='up'||!r.ok||!h.txHardware||!h.rxHardware||!h.rawHardware||!h.phcDevice)throw Error('Selected interface must be up, with hardware TX/RX timestamping and a PHC.');
      const {problem,leap}=await chrony.readiness(signal);
      if(['Insert second','Delete second'].includes(leap))await inhibitLeap(leap);
      if(problem)throw Error(`Chrony is not ready. PTP transmission has not started. ${problem}`);
    },
    startPhc(v){return spawnClock('phc2sys','/usr/sbin/phc2sys',[...phcArgs(v),'-q']);},
    async waitPhc(phc,signal){for(let i=0;i<38;i++){if(phc.age<15000&&phcStartupReady(phc.sample,activeInterface))return;await delay(1000,undefined,{signal});}throw Error('PHC did not reach initial readiness. PTP transmission has not started.');},
    startPtp(){return spawnClock('ptp4l','/usr/sbin/ptp4l',ptpArgs());},
    async waitMaster(v,signal){const deadline=performance.now()+35000;let problem='No successful PMC response.';for(let i=0;i<8&&performance.now()<deadline;i++){
      const r=await run('/usr/sbin/pmc',managedVerificationArgs(v),3000,signal);
      if(r.ok)problem=managedMasterProblem(r.stdout,v,false)??'Grandmaster time property initialization failed.';
      if(r.ok&&managedMasterReady(r.stdout,v,false)){
        // Only this privileged engine initializes the fixed local writable socket.
        // The dashboard and its status collectors continue to use the read-only socket.
        const initialized=await run('/usr/sbin/pmc',['-u','-b','0','-d',String(v.domain),'-s','/var/run/ptp4l',grandmasterSettingsCommand(v)],3000,signal);
        if(initialized.ok&&parsePmc(initialized.stdout).GRANDMASTER_SETTINGS_NP?.length){const confirmed=await run('/usr/sbin/pmc',managedVerificationArgs(v),3000,signal);if(confirmed.ok){problem=managedMasterProblem(confirmed.stdout,v);if(!problem)return;}}
      }
      await delay(1000,undefined,{signal});
    }throw Error(`Managed PTP port or advertised time properties failed live validation. ${problem}`);},
    async notifyReady(signal){const r=await run('/usr/bin/systemd-notify',['--ready','--status=PTP and PHC running'],5000,signal);if(!r.ok)throw Error('Could not notify systemd that the Grandmaster is ready.');},
    async health(phc,signal){let unhealthyNtp=0,checks=0;while(!signal.aborted){await delay(5000,undefined,{signal});if(phc.age>35000||phc.sample?.clock!==activeInterface||rms(phc.sample)>1000000||max(phc.sample)>5000000)throw Error('PHC measurements stale or severely out of bounds; stopping PTP.');if(++checks%6===0){const r=await chrony.query('tracking',signal);const leap=parseTracking(r.stdout).leap;if(r.ok&&['Insert second','Delete second'].includes(leap))await inhibitLeap(leap);unhealthyNtp=r.ok&&leap==='Normal'?0:unhealthyNtp+1;if(unhealthyNtp>=3)throw Error(`NTP reference no longer synchronized; stopping PTP. ${r.ok?`Chrony leap status: ${leap??'unavailable'}.`:commandProblem(r)}`);}}}
  };
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
  if(process.argv.length===3&&process.argv[2]==='--check-chrony'){
    try{const {problem}=await createChronyMonitor().readiness();if(problem)throw Error(problem);console.log('Chrony ready: synchronized, normal leap status, remaining correction within 1 ms.');}catch(e){console.error(`Chrony preflight failed: ${e.message}`);process.exitCode=1;}
  }else if(process.argv.length!==2){console.error('Unsupported managed-engine arguments.');process.exitCode=1;}
  else{
  const s=await lstat(MANAGED_CONFIG);if(!s.isFile()||s.uid!==0||s.gid!==0||(s.mode&0o022)||s.size>65536)throw Error('Managed profile must be a root-owned regular file.');
  const config=parseManaged(await readFile(MANAGED_CONFIG,'utf8'));
  const controller=new AbortController();for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>controller.abort());
  try{await superviseManaged(config,linuxDeps(),controller.signal);}catch(e){console.error(`Managed Grandmaster stopped: ${e.message}`);process.exitCode=1;}
  }
}
