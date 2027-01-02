import { grandmasterState, serviceControls } from './service-model.js';
const $=id=>document.getElementById(id);
const labels={priority1:'Priority 1',priority2:'Priority 2',logAnnounceInterval:'Announce log interval',logSyncInterval:'Sync log interval',logMinDelayReqInterval:'Minimum delay request log interval'};
const profileLabels={domain:'PTP domain',interface:'Network interface',transport:'Transport',delayMechanism:'Delay mechanism',utcOffset:'TAI − UTC offset (s)'};
let setupRequired=false,config=null,pending=null,busy=false,latest=null,serviceAction=null,waitingForSample=null,expectedState=null;
const say=(text,tone='')=>{$('admin-message').textContent=text;$('admin-message').className=`form-note ${tone}`;};
const sayService=(text,tone='')=>{const message=$('gm-service-message');message.textContent=text;message.className=`form-note ${tone}`;message.hidden=!text;};
const setState=(text,tone='')=>{$('admin-state').textContent=text;$('admin-state').className=`pill ${tone}`;};
const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
async function api(action,body){
  const res=await fetch(`/api/admin/${action}`,{method:body===undefined?'GET':'POST',credentials:'same-origin',headers:body===undefined?{}:{'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),cache:'no-store',signal:AbortSignal.timeout(605000)});
  const data=await res.json();
  if(res.status===401&&!action.startsWith('auth/')){locked();void setup();}
  if(!res.ok)throw Error(data.error||`Request failed (${res.status})`);return data;
}
function renderServiceControl(){
  const unit=latest?.unit||config?.unit, authorized=!!(config&&(!latest?.unit||latest.unit===config.unit));
  const state=grandmasterState(latest?.snapshot,unit,latest?.stale);
  const label=serviceAction?({start:'STARTING',stop:'STOPPING',restart:'RESTARTING'})[serviceAction]:waitingForSample!==null?'CHECKING STATUS':state.toUpperCase();
  const badge=$('gm-service-state');badge.textContent=label;badge.className=`pill ${!serviceAction&&waitingForSample===null?(state==='running'?'good':state==='failed'?'bad':state==='stopped'?'':'warn'):'warn'}`;
  $('admin-service-name').textContent=unit||'Waiting for service status.';
  $('gm-service-access').hidden=authorized;
  const allowed=serviceControls(state,authorized,busy||waitingForSample!==null);
  for(const button of document.querySelectorAll('[data-service]'))button.disabled=!allowed[button.dataset.service];
}
function setBusy(next){busy=next;$('admin-submit').disabled=next;for(const button of $('admin-panel').querySelectorAll('button'))button.disabled=next;if(!next){$('admin-apply').disabled=!pending;$('admin-rollback').disabled=!config?.rollbackAvailable;$('ntp-add').disabled=!config?.ntpAvailable||$('ntp-editor').children.length>=8;}renderServiceControl();}
function invalidate(){pending=null;$('admin-apply').disabled=true;$('preview-output').replaceChildren(el('p','Review changes before applying.'));}
function profileFields(pairs){$('admin-profile').replaceChildren(...pairs.flatMap(([label,value])=>[el('dt',label),el('dd',value||'—')]));}
function renderProfile(next){
  const editor=$('profile-editor'),managed=next.engineMode==='managed';
  $('engine-mode').textContent=managed?'MANAGED':'ADOPTED';$('engine-mode').className=`pill ${managed?'good':''}`;
  $('profile-note').textContent=managed?'The engine coordinates PTP and PHC on the selected interface. Use the correct TAI–UTC offset; changing the domain, transport or interface interrupts PTP. No named broadcast profile compliance is implied.':'Existing LinuxPTP setup. Domain, interface and transport remain read-only until a planned migration.';
  editor.hidden=!managed;editor.replaceChildren();if(!managed)return;
  for(const [key,title] of Object.entries(profileLabels)){
    const label=el('label',title);let input;
    if(['domain','utcOffset'].includes(key)){input=el('input');input.type='number';input.min='0';input.max=key==='domain'?'255':'99';input.step='1';input.required=true;}
    else {input=el('select');const choices=key==='interface'?next.interfaces.filter(i=>i.available&&i.hardwareTimestamping&&i.phcDevice&&i.link==='up').map(i=>({value:i.name,text:`${i.name} (${i.phcDevice})`})):(key==='transport'?next.transports:next.delayMechanisms).map(v=>({value:v,text:v}));if(!choices.some(o=>o.value===next.profile[key]))choices.unshift({value:next.profile[key],text:`${next.profile[key]} (current)`});for(const choice of choices){const option=el('option',choice.text);option.value=choice.value;input.append(option);}}
    input.value=String(next.profile[key]);input.dataset.profile=key;input.addEventListener('input',invalidate);input.addEventListener('change',invalidate);label.append(input);editor.append(label);
  }
}
function sourceRow(row={host:'',prefer:false}){
  const wrap=el('div',undefined,'source-row');
  const host=el('input');host.type='text';host.maxLength=253;host.placeholder='NTP hostname or IP';host.value=row.host;host.setAttribute('aria-label','NTP server hostname or IP');host.className='source-host';
  const label=el('label',undefined,'prefer-label'),prefer=el('input');prefer.type='checkbox';prefer.checked=row.prefer;prefer.className='source-prefer';label.append(prefer,document.createTextNode('Prefer'));
  const remove=el('button','Remove');remove.type='button';remove.addEventListener('click',()=>{wrap.remove();invalidate();$('ntp-add').disabled=false;});
  host.addEventListener('input',invalidate);prefer.addEventListener('change',()=>{if(prefer.checked)for(const other of $('ntp-editor').querySelectorAll('.source-prefer'))if(other!==prefer)other.checked=false;invalidate();});
  wrap.append(host,label,remove);return wrap;
}
function renderConfig(next){
  config=next;pending=null;$('admin-panel').hidden=false;setState('UNLOCKED','good');$('admin-login').hidden=true;$('admin-hint').textContent='Administrator session is active. Lock when finished.';
  $('admin-revision').textContent=`Revision ${next.revision.slice(0,12)}`;profileFields([['PTP domain',next.domain],['Interface',next.interface],['Transport',next.transport],['Delay mechanism',next.delayMechanism]]);
  renderProfile(next);
  $('ptp-editor').replaceChildren(...Object.entries(labels).map(([key,title])=>{const label=el('label',title);const input=el('input');input.type='number';input.step='1';input.min=String(next.limits[key].min);input.max=String(next.limits[key].max);input.value=next.ptp[key]??'';input.dataset.key=key;input.disabled=!next.editable[key];input.addEventListener('input',invalidate);label.append(input);if(input.disabled)label.append(el('small','Not editable in this configuration.','muted'));return label;}));
  $('ntp-editor').replaceChildren(...next.ntp.map(sourceRow));$('ntp-add').disabled=!next.ntpAvailable||next.ntp.length>=8;$('ntp-manage-note').textContent=next.ntpAvailable?'At most one of these managed sources can be preferred.':next.ntpReason;
  $('admin-rollback').disabled=!next.rollbackAvailable;renderServiceControl();
  $('admin-rollback').title=next.backupAt?`Previous backup: ${next.backupAt}`:'';invalidate();
}
function gather(){
  const ptp={};for(const input of $('ptp-editor').querySelectorAll('input:not(:disabled)')){if(!input.checkValidity()||input.value==='')throw Error('Check the PTP interval and priority values.');ptp[input.dataset.key]=Number(input.value);}
  const body={revision:config.revision,ptp};if(config.engineMode==='managed'){body.profile={};for(const input of $('profile-editor').querySelectorAll('[data-profile]')){if(!input.checkValidity()||input.value==='')throw Error('Check the managed PTP profile values.');body.profile[input.dataset.profile]=input.type==='number'?Number(input.value):input.value;}}if(config.ntpAvailable)body.ntp=[...$('ntp-editor').children].map(row=>({host:row.querySelector('.source-host').value.trim(),prefer:row.querySelector('.source-prefer').checked}));return body;
}
async function reload(){renderConfig(await api('config'));}
async function operation(fn,report=say){if(busy)return;setBusy(true);try{await fn();}catch(e){report(e.message,'bad');}finally{setBusy(false);}}
function locked(){
  config=null;pending=null;$('admin-panel').hidden=true;$('admin-login').hidden=false;
  setState('LOCKED');sayService('');renderServiceControl();
}
function showLogin(first){
  setupRequired=first;locked();
  const link=el('a',first?'set the administrator password':'unlock administrator access');link.href='#configuration';
  $('gm-service-access').replaceChildren(document.createTextNode(first?'First setup: ':'To control the service, '),link,document.createTextNode('.'));
  $('admin-password-confirm-label').hidden=!first;
  $('admin-password-confirm').required=first;
  $('admin-password').autocomplete=first?'new-password':'current-password';
  $('admin-submit').textContent=first?'Set password':'Unlock';
  $('admin-hint').textContent=first?'Set an administrator password (at least 12 characters).':'Enter the administrator password to unlock configuration.';
  if(first)setState('SETUP REQUIRED','warn');
}
async function setup(checkOnly=false){
  try{
    const res=await fetch('/api/admin/info',{cache:'no-store',credentials:'same-origin'});
    const info=await res.json();if(!res.ok)throw Error(info.error||'Management unavailable.');
    if(!info.enabled){locked();$('admin-login').hidden=true;$('admin-hint').textContent='Read-only monitoring is active. Enable configuration on the server with deploy/enable-management.sh.';return;}
    if(!info.local){locked();$('admin-login').hidden=true;$('admin-hint').textContent=`For security, configuration is local-only. Open an SSH tunnel to port ${info.port} on 127.0.0.1 and open http://127.0.0.1:${info.port}/ in your browser.`;return;}
    if(info.authenticated){if(!config&&!checkOnly)await reload();return;}
    const expired=!!config;
    showLogin(info.setupRequired===true);
    if(expired)say('Administrator session ended. Sign in again.','warn');
  }catch(e){if(config)locked();$('admin-login').hidden=true;$('admin-hint').textContent=e.message||'Management availability could not be checked.';}
}
$('admin-login').addEventListener('submit',async e=>{
  e.preventDefault();if(busy)return;
  const password=$('admin-password').value,confirmPassword=$('admin-password-confirm').value,first=setupRequired;
  if(first&&password!==confirmPassword){say('Passwords do not match.','bad');return;}
  $('admin-password').value='';$('admin-password-confirm').value='';
  await operation(async()=>{
    await api(first?'auth/setup':'auth/login',first?{password,confirmPassword}:{password});
    await reload();say('Administrator session unlocked.','good');
  });
});
$('admin-lock').addEventListener('click',()=>operation(async()=>{
  await api('auth/logout',{});showLogin(false);say('Administrator session locked.');$('admin-password').focus();
}));
window.setInterval(()=>{if(!busy&&config&&document.visibilityState==='visible')void setup(true);},60000);
$('admin-reload').addEventListener('click',()=>operation(async()=>{await reload();say('Configuration reloaded.','good');}));
$('ntp-add').addEventListener('click',()=>{if($('ntp-editor').children.length<8){const row=sourceRow();$('ntp-editor').append(row);row.querySelector('input').focus();invalidate();$('ntp-add').disabled=$('ntp-editor').children.length>=8;}});
$('admin-preview').addEventListener('click',()=>operation(async()=>{
  invalidate();const body=gather(),result=await api('preview',body);const output=$('preview-output');output.replaceChildren();
  if(!result.ptpChanged&&!result.ptpRestart&&!result.ntpReload){output.append(el('p','No changes detected.'));return;}
  if(result.changes.length){const table=el('table');const head=el('thead'),tr=el('tr');for(const h of ['Parameter','Current','Proposed'])tr.append(el('th',h));head.append(tr);const tbody=el('tbody');for(const change of result.changes){const row=el('tr');row.append(el('td',labels[change.field]||profileLabels[change.field]||change.field),el('td',String(change.before)),el('td',String(change.after)));tbody.append(row);}table.append(head,tbody);output.append(table);}
  if(result.ntpReload){const text=rows=>rows.length?rows.map(r=>`${r.host}${r.prefer?' (preferred)':''}`).join(', '):'None';output.append(el('p',`Managed NTP sources: ${text(result.ntpBefore)} → ${text(result.ntpAfter)}`));}
  output.append(el('p',result.ptpRestart?'PTP distribution will be interrupted during restart. A backup will be created before applying.':result.ptpChanged?'The managed engine is stopped. The new profile will be saved without starting PTP.':'Chrony will reload managed sources. Existing sources are preserved.','warn'));
  pending=body;say('Preview ready. Review the impact before applying.','good');
}));
$('admin-apply').addEventListener('click',()=>{if(!pending||busy||!window.confirm('Apply the reviewed changes? PTP changes may interrupt distribution.'))return;const body={...pending,confirm:true};operation(async()=>{say('Applying changes and checking services…');const result=await api('apply',body);await reload();say(result.message,'good');});});
$('admin-rollback').addEventListener('click',()=>{if(!config?.rollbackAvailable||busy||!window.confirm('Restore the prior configuration? PTP changes may require a restart.'))return;operation(async()=>{say('Restoring previous configuration…');const result=await api('rollback',{revision:config.revision,confirm:true});await reload();say(result.message,'good');});});
for(const button of document.querySelectorAll('[data-service]'))button.addEventListener('click',()=>{
  const action=button.dataset.service;
  if(button.disabled||busy||!config)return;
  const confirmation=action==='start'?'Start the Grandmaster and begin PTP distribution?':`${action==='stop'?'Stop':'Restart'} the Grandmaster? PTP distribution will be interrupted; Chrony and the dashboard stay running.`;
  if(!window.confirm(confirmation))return;
  serviceAction=action;
  operation(async()=>{
    sayService(action==='start'?'Starting the Grandmaster. Waiting for the engine readiness checks.':`Sending ${action} command.`);
    try {
      const result=await api('service',{action,confirm:true});
      waitingForSample=latest?.snapshot?.timestamp||'';
      expectedState=action==='stop'?'stopped':'running';
      sayService(`${result.message} Waiting for the next monitoring sample.`,'good');
      window.dispatchEvent(new Event('velvet:refresh'));
    } finally { serviceAction=null; }
  },sayService);
});

let limits={ntp:100,phc:1000};
try{const saved=JSON.parse(localStorage.getItem('velvet-alert-limits')||'null');if(saved&&Number.isFinite(saved.ntp)&&saved.ntp>=1&&saved.ntp<=1000000&&Number.isFinite(saved.phc)&&saved.phc>=1&&saved.phc<=1000000000)limits=saved;}catch{}
$('ntp-limit').value=limits.ntp;$('phc-limit').value=limits.phc;
function renderAlerts(){
  if(!latest)return;const {snapshot:s,stale}=latest;const issues=[];
  if(stale||!s)issues.push(['Monitoring data is stale or unavailable.','bad']);
  else{const stopped=grandmasterState(s,latest?.unit)==='stopped';if(stopped)issues.push(['Grandmaster service is stopped. PTP is not being distributed.','warn']);else if(!s.ptp?.available||s.ptp.state!=='MASTER')issues.push(['Grandmaster port is not reporting MASTER.','warn']);if(!s.ntp?.available||!s.ntp.synchronized)issues.push(['NTP reference is unavailable or unsynchronized.','warn']);
    if(Number.isFinite(s.ntp?.lastOffsetSec)&&Math.abs(s.ntp.lastOffsetSec*1e6)>limits.ntp)issues.push([`NTP last offset ${Math.abs(s.ntp.lastOffsetSec*1e6).toFixed(1)} µs exceeds ${limits.ntp} µs.`,'warn']);
    if(!stopped){const phc=s.phc?.kind==='summary'?s.phc.rmsNs:Math.abs(s.phc?.offsetNs);if(!Number.isFinite(phc))issues.push(['PHC measurement unavailable.','warn']);else if(phc>limits.phc)issues.push([`PHC offset ${Math.round(phc)} ns exceeds ${limits.phc} ns.`,'warn']);}}
  const stopped=!latest.stale&&grandmasterState(latest.snapshot,latest.unit)==='stopped';
  const summary=$('alert-summary');summary.textContent=issues.length?`${issues.length} ACTIVE`:stopped?'PTP STOPPED':'NO ACTIVE ALERTS';summary.className=`pill ${issues.length?'warn':stopped?'':'good'}`;$('alert-list').replaceChildren(...(stopped?[el('p','PTP and PHC alerts are paused while the Grandmaster is stopped. NTP remains monitored.','muted')]:[]),...(issues.length?issues.map(([text,tone])=>el('p',text,tone)):stopped?[]:[el('p','Current measurements are within the configured thresholds.','good')]));
}
window.addEventListener('velvet:status',e=>{
  latest=e.detail;
  if(waitingForSample!==null){
    if(latest.stale){waitingForSample=null;expectedState=null;sayService('Command completed, but monitoring status is unavailable. Check the service status.','warn');}
    else if(latest.snapshot?.timestamp&&latest.snapshot.timestamp!==waitingForSample){
      waitingForSample=null;const observed=grandmasterState(latest.snapshot,latest.unit);
      sayService(`Latest systemd state: ${observed.toUpperCase()}.`,observed===expectedState?'good':'warn');expectedState=null;
    }
  }
  renderServiceControl();renderAlerts();
});
$('alert-save').addEventListener('click',()=>{const n=$('ntp-limit'),p=$('phc-limit');if(!n.checkValidity()||!p.checkValidity()||!n.value||!p.value)return;limits={ntp:Number(n.value),phc:Number(p.value)};try{localStorage.setItem('velvet-alert-limits',JSON.stringify(limits));}catch{}renderAlerts();});
renderServiceControl();setup();
