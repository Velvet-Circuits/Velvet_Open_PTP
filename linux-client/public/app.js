// SPDX-License-Identifier: MIT
const $=id=>document.getElementById(id);
const show=(id,v)=>$(id).textContent=v??'—';
const micro=n=>Number.isFinite(n)?(n/1000).toFixed(3)+' µs':'—';
const fetchJson=async(path,options)=>{const r=await fetch(path,options);const j=await r.json();if(!r.ok)throw Error(j.error??'Request failed');return j;};
let points=[],interfaces=[],generated=null;
function chart(){
  const c=$('history'),r=c.getBoundingClientRect(),dpr=window.devicePixelRatio||1;
  c.width=Math.round(r.width*dpr);c.height=Math.round(r.height*dpr);const ctx=c.getContext('2d');ctx.scale(dpr,dpr);
  const w=r.width,h=r.height, left=67,right=w-12,top=15,bottom=h-23;
  const samples=points.slice(-120);const values=samples.flatMap(x=>[x.offsetNs,x.systemOffsetNs]).filter(Number.isFinite);
  const max=Math.max(1000,...values.map(Math.abs));ctx.font='11px system-ui';ctx.fillStyle='#a3a6b8';
  for(let i=0;i<5;i++){const y=top+(bottom-top)*i/4;ctx.strokeStyle='#2a2d3b';ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(right,y);ctx.stroke();ctx.fillText(((max-max*i/2)/1000).toFixed(2)+' µs',0,y+3);}
  const x=i=>left+(right-left)*i/Math.max(1,samples.length-1),y=n=>top+(max-n)/(2*max)*(bottom-top);
  for(const [key,color] of [['offsetNs','#57d6a0'],['systemOffsetNs','#b7a3ff']]){ctx.strokeStyle=color;ctx.lineWidth=1.5;ctx.beginPath();let drawing=false;samples.forEach((s,i)=>{const n=s[key];if(!Number.isFinite(n)){drawing=false;return;}if(drawing)ctx.lineTo(x(i),y(n));else{ctx.moveTo(x(i),y(n));ctx.lineTo(x(i)+.5,y(n));drawing=true;}});ctx.stroke();}
  if(samples.length){ctx.fillStyle='#a3a6b8';ctx.fillText(new Date(samples[0].timestamp).toLocaleTimeString(),left,h-4);ctx.textAlign='right';ctx.fillText(new Date(samples.at(-1).timestamp).toLocaleTimeString(),right,h-4);}
  const ptp=samples.map(s=>s.offsetNs).filter(Number.isFinite);show('stats',ptp.length?'PTP RMS '+micro(Math.sqrt(ptp.reduce((a,b)=>a+b*b,0)/ptp.length))+' · max '+micro(Math.max(...ptp.map(Math.abs))):'No valid samples');
}
window.addEventListener('resize',chart);
function listErrors(messages){$('errors').replaceChildren(...messages.map(text=>{const el=document.createElement('li');el.textContent=text;return el;}));}
function display(reply){const s=reply.snapshot;const fresh=s&&Date.now()-Date.parse(s.timestamp)<20000&&Date.now()-Date.parse(s.timestamp)>-2000;
  const p=fresh?s.ptp:null;const state=fresh?s.status:'unavailable';show('status',state);$('status').className='pill '+(state.startsWith('within')?'good':'warn');
  show('updated',fresh?'Last sample '+new Date(s.timestamp).toLocaleTimeString():'No fresh telemetry');show('offsetLabel',reply.settings?.mode==='software'?'System PTP offset':'PHC → Grandmaster offset');
  show('offset',micro(p?.offsetNs));show('system',micro(fresh?s.systemServo?.offsetNs:null));show('delay',micro(p?.pathDelayNs));show('domain',p?.domain);show('port','Port: '+(p?.portState??'—'));show('gm',p?.grandmaster);show('clock',p?.clockIdentity);show('steps',p?.stepsRemoved);show('utc',p?.utcOffset==null?'—':p.utcOffset+' s / '+(p.utcOffsetValid?'valid':'not valid'));show('mode',reply.settings?.mode);
  listErrors(fresh?(s.errors.length?s.errors:['No collection errors.']):[reply.error??'No fresh telemetry. Check the dashboard and PTP socket.']);
  const rows=(fresh?s.services:[]).flatMap(u=>{const a=document.createElement('dt'),b=document.createElement('dd');a.textContent=u.Id??'Unknown';b.textContent=u.ActiveState??'unknown';return[a,b];});$('services').replaceChildren(...rows);
}
async function refresh(){try{display(await fetchJson('/api/status'));points=await fetchJson('/api/history');chart();}catch(e){display({error:e.message});}finally{setTimeout(refresh,4000);}}
function caps(){const n=interfaces.find(x=>x.name===$('interface').value),c=n?.capabilities;show('caps',c?((c.hardwareTx&&c.hardwareRx&&c.hardwareRaw&&c.phc!==null?'Hardware timestamping available, PHC '+c.phc:'Hardware timestamping not confirmed')+' · '+n.state):'Interface capabilities not confirmed.');}
$('interface').addEventListener('input',caps);
try{interfaces=await fetchJson('/api/interfaces');for(const n of interfaces){const o=document.createElement('option');o.value=n.name;$('interfaces').append(o);}if(interfaces.length===1)$('interface').value=interfaces[0].name;caps();}catch(e){show('caps',e.message);}
$('profile').addEventListener('input',()=>{generated=null;$('download').disabled=true;$('preview').hidden=true;show('formMessage','');});
$('profile').addEventListener('submit',async e=>{e.preventDefault();generated=null;$('download').disabled=true;$('preview').hidden=true;try{const p={interface:$('interface').value,domain:$('profileDomain').valueAsNumber,timestamping:$('timestamping').value,transport:$('transport').value,delay:$('mechanism').value,announce:$('announce').valueAsNumber,sync:$('sync').valueAsNumber,delayReq:$('delayReq').valueAsNumber};const c=interfaces.find(n=>n.name===p.interface)?.capabilities;if(p.timestamping==='hardware'&&c&&!(c.hardwareTx&&c.hardwareRx&&c.hardwareRaw&&c.phc!==null))throw Error('Selected interface does not report usable hardware timestamping.');const j=await fetchJson('/api/profile/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)});generated=j.config;show('preview',generated);$('preview').hidden=false;$('download').disabled=false;show('formMessage','Profile ready. No active configuration changed.');}catch(e){show('formMessage',e.message);}});
$('download').addEventListener('click',()=>{if(!generated)return;const url=URL.createObjectURL(new Blob([generated],{type:'text/plain'}));const a=document.createElement('a');a.href=url;a.download='velvet-client.conf';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);});
void refresh();

let adminToken='',adminState=null,adminBusy=false;
const adminIds=['apply','start','stop','restart','enableBoot','disableBoot'];
const draftProfile=()=>({interface:$('interface').value,domain:$('profileDomain').valueAsNumber,timestamping:$('timestamping').value,transport:$('transport').value,delay:$('mechanism').value,announce:$('announce').valueAsNumber,sync:$('sync').valueAsNumber,delayReq:$('delayReq').valueAsNumber,syncSystemClock:$('syncSystem').checked,expectedUtcOffset:$('utcExpected').valueAsNumber});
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
  show('managedProfile',p?'Applied: '+p.interface+' · domain '+p.domain+' · '+p.timestamping+' · system clock '+(p.syncSystemClock?'enabled':'disabled'):'No applied profile.');
  show('clockConflicts',s.conflicts?.length?'Existing system clock services: '+s.conflicts.join(', ')+'. System clock adjustment requires separate conflict resolution.':'No known external system-clock services active.');
  if(s.bootConflicts?.length)$('clockConflicts').textContent+=' Enabled at boot: '+s.bootConflicts.join(', ')+'.';
  show('engineLog',s.log?.trim()||'No managed engine log entries.');
  if(loadProfile&&p){
    for(const [id,key] of [['interface','interface'],['profileDomain','domain'],['timestamping','timestamping'],['transport','transport'],['mechanism','delay'],['announce','announce'],['sync','sync'],['delayReq','delayReq'],['utcExpected','expectedUtcOffset']])$(id).value=p[key];
    $('syncSystem').checked=p.syncSystemClock;caps();
  }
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
$('apply').addEventListener('click',()=>{if(!$('profile').reportValidity()||!$('utcExpected').reportValidity())return;const p=draftProfile();if(p.syncSystemClock&&!confirm('This profile authorizes system clock adjustment when started. Apply it?'))return;void adminCall('apply',p);});
for(const id of ['start','stop','restart','enableBoot','disableBoot']){
  $(id).addEventListener('click',()=>{const action={enableBoot:'enable',disableBoot:'disable'}[id]??id;
    if(['start','restart'].includes(action)&&adminState?.profile?.syncSystemClock&&!confirm('Start clock discipline using the applied profile? Existing time services must not conflict.'))return;
    if(action==='enable'&&!confirm('Start this applied client profile automatically at boot?'))return;
    void adminCall('service',{action});});
}
setInterval(()=>{if(adminToken&&!adminBusy)void adminCall('status');},6000);
