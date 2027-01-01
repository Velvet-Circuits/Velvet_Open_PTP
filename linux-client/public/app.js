// SPDX-License-Identifier: MIT
const $=id=>document.getElementById(id);
const show=(id,v)=>$(id).textContent=v??'—';
const micro=n=>Number.isFinite(n)?(n/1000).toFixed(3)+' µs':'—';
const fetchJson=async(path,options)=>{const r=await fetch(path,options);const j=await r.json();if(!r.ok)throw Error(j.error??'Request failed');return j;};
let historyData=null,interfaces=[],generated=null,historyTimer,historyRequest=0;
function chart(){
  const c=$('history'),r=c.getBoundingClientRect(),dpr=window.devicePixelRatio||1;
  c.width=Math.round(r.width*dpr);c.height=Math.round(r.height*dpr);const ctx=c.getContext('2d');ctx.scale(dpr,dpr);
  const w=r.width,h=r.height, left=67,right=w-12,top=15,bottom=h-23;
  if(right<=left)return;
  const series=[['ptp','#57d6a0'],['system','#b7a3ff']];if($('showNtp').checked)series.push(['ntp','#f6bf66']);
  const samples=historyData?.points??[];const values=samples.flatMap(x=>series.flatMap(([key])=>[x[key]?.minNs,x[key]?.maxNs])).filter(Number.isFinite);
  const max=Math.max(1000,...values.map(Math.abs));ctx.font='11px system-ui';ctx.fillStyle='#a3a6b8';
  for(let i=0;i<5;i++){const y=top+(bottom-top)*i/4;ctx.strokeStyle='#2a2d3b';ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(right,y);ctx.stroke();ctx.fillText(((max-max*i/2)/1000).toFixed(2)+' µs',0,y+3);}
  if(!historyData)return;
  const from=Date.parse(historyData.from),to=Date.parse(historyData.to),x=t=>left+(right-left)*(t-from)/(to-from),y=n=>top+(max-n)/(2*max)*(bottom-top);
  for(const [key,color] of series){
    ctx.strokeStyle=color;ctx.lineWidth=1.5;ctx.beginPath();let previous=null;
    for(const s of samples){const b=s[key],t=Date.parse(s.timestamp);if(!b){previous=null;continue;}
      const px=x(t),py=y(b.offsetNs);
      if(previous!==null&&t-previous<=historyData.bucketMs*1.5)ctx.lineTo(px,py);else{ctx.moveTo(px,py);ctx.lineTo(px+.5,py);}
      if(b.minNs!==b.maxNs){ctx.moveTo(px,y(b.minNs));ctx.lineTo(px,y(b.maxNs));ctx.moveTo(px,py);}
      previous=t;
    }ctx.stroke();
  }
  const fmt=t=>new Date(t).toLocaleString(undefined,Number($('historyRange').value)>=720?{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}:{hour:'2-digit',minute:'2-digit',second:'2-digit'});
  ctx.fillStyle='#a3a6b8';ctx.fillText(fmt(from),left,h-4);ctx.textAlign='right';ctx.fillText(fmt(to),right,h-4);
}
window.addEventListener('resize',chart);
$('showNtp').addEventListener('change',chart);
function renderHistory(data){
  historyData=data;chart();
  const format=s=>s?.count?`${s.count.toLocaleString()} samples · RMS ${micro(s.rmsNs)} · P95 ${micro(s.p95Ns)} · P99 ${micro(s.p99Ns)} · peak ${micro(s.maxNs)} · >10 µs: ${s.overTarget.toLocaleString()}`:'No valid samples';
  show('ptpStats',format(data.stats.ptp));show('systemStats',format(data.stats.system));
  const n=data.stats.ntp;show('ntpStats',n?.count?`${n.count.toLocaleString()} estimates · RMS ${micro(n.rmsNs)} · P95 ${micro(n.p95Ns)} · peak ${micro(n.maxNs)}`:'No NTP samples');
  const p=data.stats.ptp;show('delayStats',p?.delayMeanNs==null?'—':`${micro(p.delayMeanNs)} mean · ${micro(p.delayMinNs)} min · ${micro(p.delayMaxNs)} max`);
  show('historyInfo',(data.persistent?'Persistent archive · 7 days retained':'Monitor-only · volatile history')+(data.first?' · Samples from '+new Date(data.first).toLocaleString():' · No recorded samples in this interval'));
  const list=$('historyEvents');list.replaceChildren();
  for(const item of data.events){const tr=document.createElement('tr');const values=[new Date(item.timestamp).toLocaleString(),item.kind==='sample'?item.source==='ptp'?'PTP offset >10 µs':'System offset >10 µs':item.event.replaceAll('_',' '),item.kind==='sample'?micro(item.offsetNs):(item.detail==null?'—':typeof item.detail==='string'?item.detail:JSON.stringify(item.detail))];for(const v of values){const td=document.createElement('td');td.textContent=v;tr.append(td);}list.append(tr);}
  if(!data.events.length){const tr=document.createElement('tr'),td=document.createElement('td');td.colSpan=3;td.textContent='No recorded events or anomalies in this interval.';tr.append(td);list.append(tr);}
}
async function loadHistory(){
  clearTimeout(historyTimer);const request=++historyRequest,minutes=Number($('historyRange').value);
  $('historyExport').href='/api/history.csv?minutes='+minutes;
  try{const data=await fetchJson('/api/history?minutes='+minutes);if(request===historyRequest)renderHistory(data);}
  catch(e){if(request===historyRequest)show('historyInfo','History unavailable: '+e.message);}
  finally{if(request===historyRequest)historyTimer=setTimeout(loadHistory,minutes>60?60000:10000);}
}
$('historyRange').addEventListener('change',()=>{historyData=null;chart();show('historyInfo','Loading selected interval…');void loadHistory();});
function listErrors(messages){$('errors').replaceChildren(...messages.map(text=>{const el=document.createElement('li');el.textContent=text;return el;}));}
function display(reply){const s=reply.snapshot;const fresh=s&&Date.now()-Date.parse(s.timestamp)<20000&&Date.now()-Date.parse(s.timestamp)>-2000;
  const p=fresh?s.ptp:null;const state=fresh?s.status:'unavailable';show('status',state);$('status').className='pill '+(state.startsWith('within')||state==='NTP synchronized (reported)'?'good':'warn');
  const source=fresh?s.clockSource:null,ntp=fresh?s.ntp:null;
  show('clockSource',source==='ptp'?'PTP · system writer':source==='ntp'?'NTP · system writer':s?.sourceState==='holdover'?'Holdover':'No active clock writer');
  $('clockSource').className='pill '+(source==='ptp'||source==='ntp'&&ntp?.synchronized?'good':'warn');
  show('updated',fresh?'Last sample '+new Date(s.timestamp).toLocaleTimeString():'No fresh telemetry');show('offsetLabel',reply.settings?.mode==='software'?'System PTP offset':'PHC → Grandmaster offset');
  show('systemLabel',source==='ntp'?'NTP system offset':'System servo offset');show('systemNote',source==='ntp'?'Chrony estimate · not a PTP offset':'UTC-adjusted PHC → system');
  show('offset',micro(p?.offsetNs));show('system',micro(source==='ntp'?ntp?.offsetNs:fresh?s.systemServo?.offsetNs:null));show('delay',micro(p?.pathDelayNs));show('domain',p?.domain);show('port','Port: '+(p?.portState??'—'));show('gm',p?.grandmaster);show('clock',p?.clockIdentity);show('steps',p?.stepsRemoved);show('utc',p?.utcOffset==null?'—':p.utcOffset+' s / '+(p.utcOffsetValid?'valid':'not valid'));show('mode',reply.settings?.mode);
  show('currentPolicy',reply.settings?.managed?policyName(reply.settings?.clockPolicy):'Monitor only');show('ntpServer',ntp?.server);show('ntpState',ntp?`${ntp.stratum??'—'} / ${ntp.leapStatus??'—'}`:'—');show('ntpDelay',ntp?`${micro(ntp.rootDelayNs)} / ${micro(ntp.rootDispersionNs)}`:'—');
  listErrors(fresh?(s.errors.length?s.errors:['No collection errors.']):[reply.error??'No fresh telemetry. Check the dashboard and PTP socket.']);
  const rows=(fresh?s.services:[]).flatMap(u=>{const a=document.createElement('dt'),b=document.createElement('dd');a.textContent=u.Id??'Unknown';b.textContent=u.ActiveState??'unknown';return[a,b];});$('services').replaceChildren(...rows);
}
async function refresh(){try{display(await fetchJson('/api/status'));}catch(e){display({error:e.message});}finally{setTimeout(refresh,1000);}}
function caps(){const n=interfaces.find(x=>x.name===$('interface').value),c=n?.capabilities;show('caps',c?((c.hardwareTx&&c.hardwareRx&&c.hardwareRaw&&c.phc!==null?'Hardware timestamping available, PHC '+c.phc:'Hardware timestamping not confirmed')+' · '+n.state):'Interface capabilities not confirmed.');}
$('interface').addEventListener('input',caps);
try{interfaces=await fetchJson('/api/interfaces');for(const n of interfaces){const o=document.createElement('option');o.value=n.name;$('interfaces').append(o);}if(interfaces.length===1)$('interface').value=interfaces[0].name;caps();}catch(e){show('caps',e.message);}
$('profile').addEventListener('input',()=>{generated=null;$('download').disabled=true;$('preview').hidden=true;show('formMessage','');});
$('profile').addEventListener('submit',async e=>{e.preventDefault();generated=null;$('download').disabled=true;$('preview').hidden=true;try{const p={interface:$('interface').value,domain:$('profileDomain').valueAsNumber,timestamping:$('timestamping').value,transport:$('transport').value,delay:$('mechanism').value,announce:$('announce').valueAsNumber,sync:$('sync').valueAsNumber,delayReq:$('delayReq').valueAsNumber};const c=interfaces.find(n=>n.name===p.interface)?.capabilities;if(p.timestamping==='hardware'&&c&&!(c.hardwareTx&&c.hardwareRx&&c.hardwareRaw&&c.phc!==null))throw Error('Selected interface does not report usable hardware timestamping.');const j=await fetchJson('/api/profile/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)});generated=j.config;show('preview',generated);$('preview').hidden=false;$('download').disabled=false;show('formMessage','Profile ready. No active configuration changed.');}catch(e){show('formMessage',e.message);}});
$('download').addEventListener('click',()=>{if(!generated)return;const url=URL.createObjectURL(new Blob([generated],{type:'text/plain'}));const a=document.createElement('a');a.href=url;a.download='velvet-client.conf';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);});
void refresh();
void loadHistory();

let adminToken='',adminState=null,adminBusy=false;
const adminIds=['apply','start','stop','restart','enableBoot','disableBoot'];
function policyName(p){return {'ptp-only':'PTP only','ntp-only':'NTP only','ptp-preferred':'PTP preferred · NTP fallback'}[p]??'PTP only';}
const draftProfile=()=>({interface:$('interface').value,domain:$('profileDomain').valueAsNumber,timestamping:$('timestamping').value,transport:$('transport').value,delay:$('mechanism').value,announce:$('announce').valueAsNumber,sync:$('sync').valueAsNumber,delayReq:$('delayReq').valueAsNumber,syncSystemClock:$('syncSystem').checked,expectedUtcOffset:$('utcExpected').valueAsNumber,clockPolicy:$('clockPolicy').value,ntpPrimary:$('ntpPrimary').value.trim(),ntpSecondary:$('ntpSecondary').value.trim(),ptpLossSeconds:$('ptpLossSeconds').valueAsNumber,ptpRecoverySeconds:$('ptpRecoverySeconds').valueAsNumber});
function policyFields(){const policy=$('clockPolicy').value,ntp=policy!=='ptp-only',auto=policy==='ptp-preferred';
  $('ntpPrimary').disabled=!ntp;$('ntpPrimary').required=ntp;$('ntpSecondary').disabled=!ntp;
  $('ptpLossSeconds').disabled=!auto;$('ptpRecoverySeconds').disabled=!auto;
  $('interface').required=policy!=='ntp-only';$('profile').querySelector('button[type="submit"]').disabled=policy==='ntp-only';
  if(adminState)show('ntpAvailability',adminState.ntpAvailable?'Chrony available. Only one managed system clock writer may run. Automatic fallback requires hardware PTP.':'Chrony unavailable. Install with: bash install.sh --managed --with-ntp');
}
$('clockPolicy').addEventListener('change',policyFields);policyFields();
function adminButtons(){
  const unlocked=!!adminToken&&!!adminState&&!adminBusy;
  for(const id of adminIds)$(id).disabled=!unlocked;
  $('unlock').disabled=adminBusy||!!adminToken;
  $('lock').disabled=adminBusy||!adminToken;
  if(!unlocked)return;
  const active=adminState.active==='active',idle=['inactive','failed'].includes(adminState.active);
  $('apply').disabled=!idle||adminState.boot;$('start').disabled=!idle||!adminState.profile;
  $('stop').disabled=idle;$('restart').disabled=!active;
  $('enableBoot').disabled=!active||adminState.boot;
  $('disableBoot').disabled=!adminState.boot;
}
function showAdmin(s,loadProfile=false){
  adminState=s;
  show('engineState',s.active);$('engineState').className='pill '+(s.active==='active'?'good':'warn');
  show('bootState','Boot: '+(s.boot?'enabled':'disabled'));
  show('managedBadge','Managed');
  const p=s.profile;
  show('managedProfile',p?'Applied: '+policyName(p.clockPolicy)+' · '+(p.clockPolicy==='ntp-only'?'NTP '+p.ntpPrimary:p.interface+' · domain '+p.domain+' · '+p.timestamping)+' · system clock '+(p.syncSystemClock?'enabled':'disabled'):'No applied profile.');
  show('clockConflicts',s.conflicts?.length?'Existing system clock services: '+s.conflicts.join(', ')+'. System clock adjustment requires separate conflict resolution.':'No known external system-clock services active.');
  if(s.bootConflicts?.length)$('clockConflicts').textContent+=' Enabled at boot: '+s.bootConflicts.join(', ')+'.';
  show('engineLog',s.log?.trim()||'No managed engine log entries.');
  if(loadProfile&&p){
    for(const [id,key] of [['interface','interface'],['profileDomain','domain'],['timestamping','timestamping'],['transport','transport'],['mechanism','delay'],['announce','announce'],['sync','sync'],['delayReq','delayReq'],['utcExpected','expectedUtcOffset']])$(id).value=p[key];
    $('syncSystem').checked=p.syncSystemClock;caps();
    for(const id of ['clockPolicy','ntpPrimary','ntpSecondary','ptpLossSeconds','ptpRecoverySeconds'])if(p[id]!=null)$(id).value=p[id];
  }
  policyFields();
  adminButtons();
}
async function adminCall(action,data={},load=false){
  if(adminBusy||!adminToken)return;
  adminBusy=true;adminButtons();
  try{
    const s=await fetchJson('/api/admin/'+action,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+adminToken},body:JSON.stringify(data)});
    showAdmin(s,load);
    if(action!=='status')show('adminMessage','Completed: '+(action==='service'?data.action:action));
    else if(load)show('adminMessage','Management unlocked.');
  }catch(e){
    show('adminMessage',e.message);
    if(action==='status'&&!adminState){adminToken='';}
  }finally{adminBusy=false;adminButtons();}
}
try{const info=await fetchJson('/api/admin/info');show('managementNote',info.enabled?'Enter the local administrator token to unlock configuration and service controls.':'Management broker unavailable. Run the updated installation procedure.');$('unlock').disabled=!info.enabled;}catch{show('managementNote','Management availability could not be checked.');}
$('unlock').addEventListener('click',()=>{const token=$('adminToken').value.trim();if(!/^[a-f0-9]{64}$/.test(token)){show('adminMessage','Enter the 64-character administrator token.');return;}adminToken=token;$('adminToken').value='';void adminCall('status',{},true);});
$('lock').addEventListener('click',()=>{adminToken='';adminState=null;show('engineState','Locked');show('bootState','Boot: unknown');show('engineLog','Unlock management to view the recent journal.');show('adminMessage','Management locked. Clock service unchanged.');adminButtons();});
$('apply').addEventListener('click',()=>{if(!$('profile').reportValidity()||!$('utcExpected').reportValidity()||!['ntpPrimary','ntpSecondary','ptpLossSeconds','ptpRecoverySeconds'].every(id=>$(id).reportValidity()))return;const p=draftProfile();
  if(p.clockPolicy!=='ptp-only'&&!p.syncSystemClock){show('adminMessage','NTP policies require explicit Synchronize system clock opt-in.');return;}
  if(p.clockPolicy==='ptp-preferred'&&p.timestamping!=='hardware'){show('adminMessage','PTP preferred requires hardware timestamping in this preview.');return;}
  if(p.clockPolicy!=='ptp-only'&&!adminState?.ntpAvailable){show('adminMessage','Chrony is not installed. Run install.sh --managed --with-ntp.');return;}
  if(p.syncSystemClock&&!confirm('This profile authorizes system clock adjustment using '+policyName(p.clockPolicy)+'. Apply it?'))return;void adminCall('apply',p);});
for(const id of ['start','stop','restart','enableBoot','disableBoot']){
  $(id).addEventListener('click',()=>{const action={enableBoot:'enable',disableBoot:'disable'}[id]??id;
    if(['start','restart'].includes(action)&&adminState?.profile?.syncSystemClock&&!confirm('Start clock discipline using the applied profile? Existing time services must not conflict.'))return;
    if(action==='enable'&&!confirm('Start this applied client profile automatically at boot?'))return;
    void adminCall('service',{action});});
}
setInterval(()=>{if(adminToken&&!adminBusy)void adminCall('status');},6000);
