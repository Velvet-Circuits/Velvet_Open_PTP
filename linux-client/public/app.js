// SPDX-License-Identifier: MIT
import {drawHistoryChart,renderQualitySummary,scaleText,DEFAULT_TOLERANCE_NS} from './history-view.mjs';
const $=id=>document.getElementById(id);
const show=(id,v)=>$(id).textContent=v??'—';
const micro=n=>Number.isFinite(n)?(n/1000).toFixed(3)+' µs':'—';
const fetchJson=async(path,options)=>{const r=await fetch(path,options);const j=await r.json();if(!r.ok){const e=Error(j.error??'Request failed');e.status=r.status;throw e;}return j;};
let historyData=null,interfaces=[],generated=null,historyTimer,historyRequest=0;
const chartOptions=()=>({scale:$('offsetScale').value==='auto'?null:Number($('offsetScale').value),tolerance:Number($('offsetTolerance').value)||DEFAULT_TOLERANCE_NS,trend:$('showMedian').checked});
function renderPlots(){
  const options=chartOptions();
  for(const [id,key] of [['offset-chart','ptp'],['delay-chart','delay'],['ntp-chart','ntp'],['system-chart','system']]){
    drawHistoryChart($(id),historyData,key,options);
    if(key!=='delay'){$(key+'ScaleNote').textContent=scaleText(historyData,key,options.scale);renderQualitySummary($(key+'Stats'),historyData?.stats?.[key],options.tolerance);}
  }
  for(const el of document.querySelectorAll('.trend-legend'))el.hidden=!options.trend;
}
for(const id of ['offsetScale','offsetTolerance','showMedian'])$(id).addEventListener('change',renderPlots);

window.addEventListener('resize',renderPlots);
function renderHistory(data){
  historyData=data;renderPlots();
  const p=data.stats.ptp;show('delayStats',p?.delayMeanNs==null?'—':`${micro(p.delayMeanNs)} mean · ${micro(p.delayMinNs)} min · ${micro(p.delayMaxNs)} max`);
  show('historyInfo',(data.persistent?'Persistent archive · 7 days retained':'Monitor-only · volatile history')+(data.first?' · Observed '+new Date(data.first).toLocaleString()+' – '+new Date(data.last).toLocaleString():' · No recorded samples in this interval'));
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
$('historyRange').addEventListener('change',()=>{historyData=null;renderPlots();show('delayStats','—');$('historyEvents').replaceChildren();show('historyInfo','Loading selected interval…');void loadHistory();});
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

let adminAuthenticated=false,authMode='checking',adminState=null,adminBusy=false;
const adminPost=(action,data={})=>fetchJson('/api/admin/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
const managedSettings=['interface','profileDomain','timestamping','transport','mechanism','announce','sync','delayReq','utcExpected','syncSystem','clockPolicy'];
const adminIds=['apply','start','stop','restart','enableBoot','disableBoot'];
function policyName(p){return {'ptp-only':'PTP only','ntp-only':'NTP only','ptp-preferred':'PTP preferred · NTP fallback'}[p]??'PTP only';}
const draftProfile=()=>({interface:$('interface').value,domain:$('profileDomain').valueAsNumber,timestamping:$('timestamping').value,transport:$('transport').value,delay:$('mechanism').value,announce:$('announce').valueAsNumber,sync:$('sync').valueAsNumber,delayReq:$('delayReq').valueAsNumber,syncSystemClock:$('syncSystem').checked,expectedUtcOffset:$('utcExpected').valueAsNumber,clockPolicy:$('clockPolicy').value,ntpPrimary:$('ntpPrimary').value.trim(),ntpSecondary:$('ntpSecondary').value.trim(),ptpLossSeconds:$('ptpLossSeconds').valueAsNumber,ptpRecoverySeconds:$('ptpRecoverySeconds').valueAsNumber});
function policyFields(){const policy=$('clockPolicy').value,ntp=policy!=='ptp-only',auto=policy==='ptp-preferred';
  const locked=authMode!=='unmanaged'&&(!adminAuthenticated||!adminState);
  for(const id of managedSettings)$(id).disabled=locked;
  $('ntpPrimary').disabled=locked||!ntp;$('ntpPrimary').required=ntp;$('ntpSecondary').disabled=locked||!ntp;
  $('ptpLossSeconds').disabled=locked||!auto;$('ptpRecoverySeconds').disabled=locked||!auto;
  $('interface').required=policy!=='ntp-only';$('profile').querySelector('button[type="submit"]').disabled=locked||policy==='ntp-only';
  $('download').disabled=locked||!generated;
  if(adminState)show('ntpAvailability',adminState.ntpAvailable?'Chrony available. Only one managed system clock writer may run. Automatic fallback requires hardware PTP.':'Chrony unavailable. Install with: bash install.sh --managed --with-ntp');
}
$('clockPolicy').addEventListener('change',policyFields);policyFields();
function adminButtons(){
  const unlocked=adminAuthenticated&&!!adminState&&!adminBusy;
  for(const id of adminIds)$(id).disabled=!unlocked;
  $('unlock').disabled=adminBusy||adminAuthenticated||!['setup','login'].includes(authMode);
  $('lock').disabled=adminBusy||!adminAuthenticated;
  $('adminPassword').disabled=$('adminConfirmation').disabled=adminBusy;
  policyFields();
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
  if(adminBusy||!adminAuthenticated)return;
  adminBusy=true;adminButtons();
  try{
    const s=await adminPost(action,data);
    showAdmin(s,load);
    if(action!=='status')show('adminMessage','Completed: '+(action==='service'?data.action:action));
    else if(load)show('adminMessage','Management unlocked.');
  }catch(e){
    show('adminMessage',e.message);
    if(e.status===401){lockView();authMode='login';renderAuth();show('authMessage','Session expired or revoked. Enter the password again.');}
    else if(action==='status'){adminState=null;}
  }finally{adminBusy=false;adminButtons();}
}
function lockView(){
  adminAuthenticated=false;adminState=null;generated=null;
  $('preview').hidden=true;show('preview','');show('formMessage','');
  show('engineState','Locked');$('engineState').className='pill';
  show('managedBadge','Locked');show('bootState','Boot: unknown');
  show('managedProfile','Unlock management to view the applied profile.');
  show('clockConflicts','');show('ntpAvailability','Unlock management to check Chrony availability.');
  show('engineLog','Unlock management to view the recent journal.');
  adminButtons();
}
function renderAuth(){
  const setup=authMode==='setup',enabled=setup||authMode==='login';
  $('authForm').hidden=!enabled||adminAuthenticated;
  $('lockActions').hidden=!adminAuthenticated;
  $('confirmationLabel').hidden=!setup;
  $('adminConfirmation').required=setup;
  $('adminPassword').minLength=setup?12:1;
  $('adminPassword').autocomplete=setup?'new-password':'current-password';
  $('adminPassword').placeholder=setup?'At least 12 characters':'Enter administration password';
  show('unlock',setup?'Set password and unlock':'Unlock management');
  show('authBadge',adminAuthenticated?'Unlocked':setup?'Setup required':authMode==='unmanaged'?'Monitor only':'Locked');
  $('authBadge').className='pill '+(adminAuthenticated?'good':'warn');
  show('managementNote',adminAuthenticated?'Management unlocked. Lock when finished.':setup?'First access: set an administration password to enable configuration. Monitoring stays available.':authMode==='login'?'Enter your administration password to unlock configuration and service controls.':authMode==='unmanaged'?'Management broker unavailable. Run the managed installation to enable configuration.':'Administration unavailable. Monitoring remains available.');
  adminButtons();
}
async function refreshAuth(){
  try{
    const info=await fetchJson('/api/admin/info');
    authMode=!info.enabled?'unmanaged':info.configured?'login':'setup';
    adminAuthenticated=info.authenticated===true;
    if(!adminAuthenticated)lockView();
    renderAuth();
    if(adminAuthenticated)await adminCall('status',{},true);
  }catch(e){authMode='error';lockView();renderAuth();show('authMessage',e.message);}
}
renderAuth();
$('authForm').addEventListener('submit',async e=>{
  e.preventDefault();
  if(adminBusy||adminAuthenticated||!['setup','login'].includes(authMode))return;
  const setup=authMode==='setup',password=$('adminPassword').value,confirmation=$('adminConfirmation').value;
  if(setup&&password!==confirmation){show('authMessage','Passwords do not match.');return;}
  $('adminPassword').value='';$('adminConfirmation').value='';
  adminBusy=true;adminButtons();
  try{
    const response=await adminPost(setup?'setup':'login',setup?{password,confirmation}:{password});
    if(response.authenticated!==true)throw Error('Authentication failed.');
    adminAuthenticated=true;authMode='login';renderAuth();show('authMessage',setup?'Password configured.':'');
  }catch(e){
    show('authMessage',e.message);
    if(e.status===409){adminBusy=false;await refreshAuth();}
  }finally{adminBusy=false;renderAuth();}
  if(adminAuthenticated)await adminCall('status',{},true);
});
$('lock').addEventListener('click',async()=>{
  if(adminBusy)return;
  adminBusy=true;adminButtons();
  try{await adminPost('logout');show('authMessage','Management locked. Clock service unchanged.');}
  catch(e){show('authMessage','Could not confirm session revocation: '+e.message);}
  finally{adminBusy=false;lockView();authMode='login';renderAuth();}
});
await refreshAuth();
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
setInterval(()=>{if(adminAuthenticated&&!adminBusy)void adminCall('status');},6000);
