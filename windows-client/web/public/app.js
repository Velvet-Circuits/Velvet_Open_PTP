import {drawHistoryChart,renderQualitySummary,scaleText,DEFAULT_TOLERANCE_NS} from './history-view.mjs';
import {overview} from './overview.mjs';
const $=id=>document.getElementById(id), dash='—';
const present=x=>x===null||x===undefined||x===''?dash:String(x);
const number=(x,d=2,unit='')=>typeof x==='number'&&Number.isFinite(x)?`${x.toFixed(d)}${unit}`:dash;
const yes=x=>typeof x==='boolean'?(x?'Yes':'No'):dash;
let token='', snapshot=null, busy=false, actionBusy=false, initialized=false, dirty=false, inventoryKey='';
function value(id,v,tone){const el=$(id);el.textContent=present(v);el.classList.remove('good','bad','warn');if(tone)el.classList.add(tone);}
function fields(id,pairs){$(id).replaceChildren(...pairs.flatMap(([label,v])=>{const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=present(v);return [dt,dd];}));}
function rows(id,data,cols){$(id).replaceChildren(...(data.length?data:[Array(cols).fill(dash)]).map(row=>{const tr=document.createElement('tr');for(const v of row){const td=document.createElement('td');td.textContent=present(v);tr.append(td);}return tr;}));}
function duration(ms){if(typeof ms!=='number'||!Number.isFinite(ms))return dash;const n=Math.max(0,Math.floor(ms/1000)),h=Math.floor(n/3600),m=Math.floor(n%3600/60),s=n%60;return `${h?h+'h ':''}${m}m ${String(s).padStart(2,'0')}s`;}
function textLog(id,text){const el=$(id),follow=el.scrollHeight-el.scrollTop-el.clientHeight<35;if(el.textContent!==text){el.textContent=text;if(follow)el.scrollTop=el.scrollHeight;}}
let historyData=null,historyAbort=null,historyTimer=null,exportBusy=false;
const fmtNs=n=>Number.isFinite(n)?number(n/1000,2,' µs'):dash;
const chartOptions=()=>({scale:$('offsetScale').value==='auto'?null:Number($('offsetScale').value),tolerance:Number($('offsetTolerance').value)||DEFAULT_TOLERANCE_NS,trend:$('showMedian').checked});
function renderPlots(){
  const options=chartOptions();
  for(const [id,key] of [['offset-chart','ptp'],['delay-chart','delay'],['ntp-chart','ntp']]){
    drawHistoryChart($(id),historyData,key,options);
    if(key!=='delay'){$(key+'ScaleNote').textContent=scaleText(historyData,key,options.scale);renderQualitySummary($(key+'Stats'),historyData?.stats?.[key],options.tolerance);}
  }
  for(const el of document.querySelectorAll('.trend-legend'))el.hidden=!options.trend;
}
for(const id of ['offsetScale','offsetTolerance','showMedian'])$(id).addEventListener('change',()=>{renderPlots();if(id==='offsetTolerance'&&snapshot)renderOverview(snapshot);});
function renderHistory(){
  renderPlots();
  if(!historyData){value('delayStats',dash);return;}
  const s=historyData.stats.ptp;
  value('historyInfo',String(s.count)+' valid PTP samples · '+s.invalid+' invalid · '+(historyData.first?'Observed '+new Date(historyData.first).toLocaleString()+' – '+new Date(historyData.last).toLocaleString():'No archived data for this interval'));
  value('delayStats',s.delayMeanNs!=null?'Mean '+fmtNs(s.delayMeanNs)+' · Min '+fmtNs(s.delayMinNs)+' · Max '+fmtNs(s.delayMaxNs):dash);
  if(snapshot)renderServoDiagnostics(snapshot);
  rows('historyEvents',historyData.events.map(e=>[new Date(e.timestamp).toLocaleString(),(e.event||'').replaceAll('_',' '),e.kind==='sample'?'Offset '+fmtNs(e.offsetNs)+' · delay '+fmtNs(e.delayNs):typeof e.detail==='object'?JSON.stringify(e.detail):e.detail]),3);
}
async function loadHistory(){
  clearTimeout(historyTimer);historyAbort?.abort();const controller=new AbortController();historyAbort=controller;
  const minutes=Number($('historyRange').value);
  try{const res=await fetch('/api/history?minutes='+minutes,{signal:controller.signal});const data=await res.json();if(!res.ok)throw Error(data.error||'History unavailable');if(historyAbort!==controller)return;historyData=data;renderHistory();}
  catch(e){if(e.name!=='AbortError'&&historyAbort===controller)value('historyInfo','History: '+e.message,'warn');}
  finally{if(historyAbort===controller){historyTimer=setTimeout(loadHistory,minutes<=60?10000:60000);}}
}
$('historyRange').addEventListener('change',()=>{historyData=null;renderHistory();if(snapshot)renderServoDiagnostics(snapshot);rows('historyEvents',[],3);value('historyInfo','Loading selected interval…');void loadHistory();});
$('historyExport').addEventListener('click',async()=>{
  if(!token||exportBusy)return;exportBusy=true;updateButtons();clearTimeout(historyTimer);historyAbort?.abort();historyAbort=null;
  try{const res=await fetch('/api/history.csv?minutes='+$('historyRange').value,{headers:{Authorization:'Bearer '+token}});if(!res.ok)throw Error('CSV export failed (HTTP '+res.status+'); retry shortly');const blob=await res.blob(),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='velvet-windows-client.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);}
  catch(e){value('historyInfo',e.message,'warn');}finally{exportBusy=false;updateButtons();historyTimer=setTimeout(loadHistory,2000);}
});
function setAdapters(inv,selected){const list=inv?.adapters||[],key=JSON.stringify(list.map(a=>[a.guid,a.name,a.status,a.description]));if(key!==inventoryKey||!initialized){inventoryKey=key;const opts=[new Option('Select a connected adapter','')];for(const a of list){const opt=new Option(`${a.name} · ${a.description} (${a.status})`,a.guid);opt.disabled=a.status!=='Up';opts.push(opt);}if(selected&&!list.some(a=>a.guid===selected)){opts.push(new Option(`Saved adapter ${selected} (not in inventory)`,selected));} $('adapter').replaceChildren(...opts);}if(selected!==undefined)$('adapter').value=selected;}
function showPolicy(){const automatic=$('policy').value!=='ptp-only';$('ntp-profile').hidden=!automatic;$('adapter').required=$('policy').value!=='ntp-only';$('ntp-primary').required=automatic;if(automatic)$('mode').value='adjust';const eligible=$('mode').value==='adjust'&&$('policy').value!=='ntp-only';$('fast-initial-profile').hidden=!eligible;if(!eligible)$('fast-initial-sync').checked=false;}
function loadConfig(c){setAdapters(snapshot?.inventory,c.interfaceGuid);$('domain').value=c.domain;$('mode').value=c.adjustClock?'adjust':'monitor';$('timestamp-mode').value=c.legacyTimestamp?'legacy':'precise';$('shared').checked=c.allowSharedPorts;$('policy').value=c.clockPolicy||'ptp-only';$('ntp-primary').value=c.ntpPrimary||'';$('ntp-secondary').value=c.ntpSecondary||'';$('loss-seconds').value=c.lossSeconds??30;$('recovery-seconds').value=c.recoverySeconds??60;$('fast-initial-sync').checked=c.fastInitialSync===true;$('fast-initial-threshold').value=c.fastInitialThresholdMs??100;showPolicy();dirty=false;initialized=true;}
function updateButtons(){const enabled=!!token&&!actionBusy&&!!snapshot;const stopped=snapshot?.state==='stopped';for(const el of $('config-form').elements)el.disabled=!enabled||!stopped;$('start').disabled=!enabled||!stopped||dirty||(snapshot?.config.clockPolicy!=='ntp-only'&&(!snapshot?.config.interfaceGuid||snapshot?.inventory?.preflightAvailable!==true));$('stop').disabled=!enabled||!(snapshot?.state==='running'||(snapshot?.policy?.active&&snapshot?.policy?.phase!=='stopping'));$('scan').disabled=!enabled;$('download').disabled=!enabled||!snapshot?.log;$('historyExport').disabled=!enabled||exportBusy;const peerReady=enabled&&stopped&&!dirty&&snapshot?.config.clockPolicy!=='ptp-only'&&!!snapshot?.config.ntpPrimary;$('configure-windows-time').disabled=!peerReady;$('probe-windows-time').disabled=!peerReady;}
function renderOverview(s){
  const o=overview(s,chartOptions().tolerance);
  value('overall',o.status,o.statusTone);value('clock-source',o.source,o.sourceTone);
  value('sample-status',o.sampleNote);
  value('metric-offset',fmtNs(o.offsetNs),o.offsetTone);value('offset-note',o.offsetNote);
  value('metric-p95',fmtNs(o.p95Ns),o.p95Tone);value('p95-note',o.p95Note);
  value('metric-delay',number(o.delayUs,2,' µs'));value('metric-domain',o.domain);value('metric-port',o.domainNote);
  return o;
}
function renderServoDiagnostics(s){
  const t=s.telemetry||{},p=t.sample,h=historyData?.stats?.ptp,ppm=n=>Number.isFinite(n)?number(n/1000,3,' ppm'):dash;
  const drift=s.nativeState==='running'&&t.fresh&&p&&p.ageMs<=5000?number(p.driftPpm,3,' ppm'):dash;
  fields('servo-fields',[['Engine-reported correction',drift],['Archived mean correction',ppm(h?.freqMeanPpb)],['Archived minimum correction',ppm(h?.freqMinPpb)],['Archived maximum correction',ppm(h?.freqMaxPpb)],['Managed session uptime',duration(s.uptimeMs)],['Native servo state',s.nativeState==='running'?t.quality:dash]]);
}
function render(s){
  snapshot=s;const o=renderOverview(s),t=s.telemetry||{},p=t.sample,inv=s.inventory,actual=s.policy?.active?s.policy.config:(s.runConfig||s.config),fresh=o.fresh;
  const tone=s.state==='uncertain'?'bad':s.state==='running'?'good':s.state==='stopped'?'':'warn';
  const pol=s.policy||{},ntp=pol.ntp,hasPolicy=pol.active;
  value('clock-state',o.port,o.port==='SLAVE'&&fresh?'good':o.port==='FAULTY'?'bad':o.port==='STOPPED'?'':'warn');value('engine-state',s.state.toUpperCase(),tone);
  renderServoDiagnostics(s);
  const a=s.historyArchive;value('archive-status',a?(a.error?'Archive warning: '+a.error+' · '+a.dropped+' dropped':'Persistent archive · 7 days · '+a.pending+' queued'):'Archive unavailable',a?.error?'warn':undefined);
  fields('ptp-fields',[['Port state',o.port],['Grandmaster identity',t.fresh&&s.nativeState==='running'?t.master:dash],['Domain',actual.domain],['Transport','UDP / IPv4'],['Delay mechanism','E2E'],['Slave → master',fresh?number(p.slaveToMasterUs,2,' µs'):dash],['Master → slave',fresh?number(p.masterToSlaveUs,2,' µs'):dash],['Native sample timestamp',p?.timestamp]]);
  fields('policy-fields',[['Policy',hasPolicy?pol.config?.clockPolicy:s.config.clockPolicy],['Phase',pol.phase],['Clock writer',hasPolicy?pol.writer:s.nativeState==='running'&&s.runConfig?.adjustClock?'ptp':'none'],['Windows Time guard',pol.windowsTimeGuard?(pol.phase==='fault'?'Recovery pending':'Exclusive PTP guard'): 'Not held'],['PTP candidate',pol.candidateMaster],['Candidate duration',hasPolicy?number(pol.candidateSeconds,0,' s'):dash],['Loss timer',hasPolicy?number(pol.lossSeconds,0,' s'):dash],['NTP source',ntp?.source],['NTP status',ntp?.status],['NTP stratum',ntp?.stratum],['NTP last good sync',number(ntp?.ageSeconds,1,' s')],['NTP phase offset',fmtNs(ntp?.offsetNs)],['NTP root dispersion',fmtNs(ntp?.rootDispersionNs)]]);
  value('ntp-configured',inv?.ntpConfig?'Existing Windows configuration: '+inv.ntpConfig.type+' · '+inv.ntpConfig.peers+(inv.ntpConfig.policyPresent?' · Group policy present':''):'Refresh Windows inventory to see existing NTP peers');
  fields('clock-fields',[['Windows Time service',inv?.w32time],['Elevated management',yes(inv?.elevated)],['Adjustment disabled',yes(inv?.clock?.disabled)],['Clock correction',number(inv?.clock?.ppm,3,' ppm')],['Nominal increment',inv?.clock?.increment],['Current adjustment',inv?.clock?.adjustment],['Inventory sampled',inv?.sampledAt]]);
  const adapter=inv?.adapters?.find(a=>a.guid===actual.interfaceGuid);fields('adapter-fields',[['Name',adapter?.name],['Interface',adapter?.description],['Link',adapter?.status],['Speed',adapter?.speed],['Driver',adapter?.driver],['Interface GUID',actual.interfaceGuid]]);
  fields('timestamp-fields',[['Active timestamping','Software only'],['Reported API mode',t.timestamp?.mode],['Reported time source',t.timestamp?.source],['Timestamp location',t.timestamp?.timestamp_site],['Hardware enabled by client','No']]);
  rows('listeners',(inv?.listeners||[]).map(x=>[x.address,x.port,x.pid,x.process]),4);
  $('inventory-warning').hidden=!(inv?.warnings?.length);value('inventory-warning',(inv?.warnings||[]).join(' · '),'warn');
  fields('engine-fields',[['State',s.message],['PID',s.pid],['Mode',s.nativeState==='stopped'?dash:s.runConfig?.adjustClock===true?'Active clock discipline':s.runConfig?'Monitor only':dash],['Fast initial sync',t.fastStep?`${t.fastStep.status.toUpperCase()}${t.fastStep.status==='applied'?' · '+(t.fastStep.correction_ns/1e6).toFixed(3)+' ms correction':t.fastStep.reason?' · '+t.fastStep.reason:''}`:s.runConfig?.fastInitialSync?'Waiting for native qualification':'Not armed'],['Exit code',s.exitCode],['Last error',s.lastError]]);
  const rx=t.rx||{};fields('rx-fields',[['Interval',number(typeof rx.ms==='number'?rx.ms/1000:null,2,' s')],['UDP 319',rx.udp319],['UDP 320',rx.udp320],['Sync',rx.sync],['Follow_Up',rx.follow],['Completed pairs',rx.pairs],['Reordered',rx.reordered],['Duplicates / late',rx.duplicate===undefined?dash:`${rx.duplicate} / ${rx.late}`],['Version / domain skipped',rx.version_skip===undefined?dash:`${rx.version_skip} / ${rx.domain_skip}`],['Pending slots',rx.pending_slots]]);
  fields('recovery-fields',[['Recovery messages',t.recoveryCount],['Rejected delay candidates',t.rejectedDelayCount],['Expired / evicted pairs',rx.expired===undefined?dash:`${rx.expired} / ${rx.evicted}`],['Superseded pairs',rx.superseded],['Diagnostic trace dropped',rx.trace_dropped],['Last engine error',s.lastError]]);
  textLog('caps',(t.caps||[]).join('\n')||'No capability report yet.');value('log-name',s.log||'No run log');textLog('log-lines',(t.lines||[]).join('\n')||'Waiting for engine output…');
  if(!initialized)loadConfig(s.config);else setAdapters(inv,$('adapter').value||s.config.interfaceGuid);updateButtons();
}
function valueAdminLocked(){value('admin-state','LOCKED');updateButtons();}
async function api(url,method='GET',data){const options={method,headers:{}};if(token)options.headers.Authorization='Bearer '+token;if(method==='POST'){options.headers['Content-Type']='application/json';options.body=JSON.stringify(data||{});}const res=await fetch(url,options);const value=await res.json();if(!res.ok){if(res.status===401&&token){token='';$('admin-panel').hidden=true;$('unlock-card').hidden=false;valueAdminLocked();}throw Error(value.error||`HTTP ${res.status}`);}return value;}
async function refresh(){if(busy)return;busy=true;try{render(await api('/api/status'));}catch(e){value('overall','DISCONNECTED','bad');value('sample-status',e.message);value('clock-source','Clock writer unavailable','warn');for(const id of ['metric-offset','metric-p95','metric-delay','metric-domain'])value(id,dash);value('offset-note','No fresh telemetry');value('p95-note','No fresh telemetry');value('metric-port','Port: —');snapshot=null;updateButtons();}finally{busy=false;}}
async function action(work){if(actionBusy)return;actionBusy=true;updateButtons();try{await work();}catch(e){value('admin-message',e.message,'bad');}finally{actionBusy=false;updateButtons();void refresh();}}
$('unlock').addEventListener('submit',e=>{e.preventDefault();void action(async()=>{const password=$('password').value;$('password').value='';try{token=(await api('/api/unlock','POST',{password})).token;}catch(e){token='';throw e;}$('unlock-card').hidden=true;$('admin-panel').hidden=false;value('admin-state','UNLOCKED','good');value('admin-message','Administrator controls unlocked.');try{await api('/api/inventory','POST');}catch(e){value('admin-message',e.message,'warn');}});});
$('lock').addEventListener('click',()=>{if(token)void api('/api/lock','POST').catch(()=>{});token='';$('admin-panel').hidden=true;$('unlock-card').hidden=false;value('admin-state','LOCKED');value('admin-message','Controls locked. A running engine is unaffected.');updateButtons();});
$('scan').addEventListener('click',()=>void action(async()=>{await api('/api/inventory','POST');value('admin-message','Windows inventory refreshed.');}));
$('config-form').addEventListener('input',()=>{dirty=true;showPolicy();updateButtons();});
$('restore').addEventListener('click',()=>{if(snapshot){loadConfig(snapshot.config);updateButtons();}});
$('config-form').addEventListener('submit',e=>{e.preventDefault();void action(async()=>{const c=await api('/api/config','POST',{interfaceGuid:$('adapter').value,domain:Number($('domain').value),adjustClock:$('mode').value==='adjust',legacyTimestamp:$('timestamp-mode').value==='legacy',allowSharedPorts:$('shared').checked,clockPolicy:$('policy').value,ntpPrimary:$('ntp-primary').value,ntpSecondary:$('ntp-secondary').value,lossSeconds:Number($('loss-seconds').value),recoverySeconds:Number($('recovery-seconds').value),fastInitialSync:$('fast-initial-sync').checked,fastInitialThresholdMs:Number($('fast-initial-threshold').value)});loadConfig(c);value('admin-message','Configuration saved; no engine started. Configure Windows Time separately if peers do not match.','good');value('ntp-action-result','');});});
$('configure-windows-time').addEventListener('click',()=>void action(async()=>{
  const plan=await api('/api/windows-time/plan','POST',{});
  const prompt='Configure Windows Time while it is stopped?\n\nCurrent: '+(plan.currentPeers||'(empty)')+'\nProposed: '+plan.targetPeers+'\n\nOnly the manual NTP peer list will change. '+(plan.backupExists?'The original protected backup will be preserved.':'The original peer list will be backed up for uninstall.')+'\nNo clock writer will start. Continue?';
  if(!confirm(prompt)){value('ntp-action-result','Cancelled; no change made.');return;}
  const result=await api('/api/windows-time/configure','POST',{planId:plan.planId,confirmed:true});
  value('ntp-action-result','Windows Time peers verified: '+result.currentPeers+' · service stopped'+(result.backupExists?' · original backup retained':'')+'.','good');
  value('admin-message','Windows Time configuration ready. Start the client explicitly.','good');
}));
$('probe-windows-time').addEventListener('click',()=>void action(async()=>{
  value('ntp-action-result','Testing one NTP request per saved peer…');
  const data=await api('/api/windows-time/probe','POST',{});
  value('ntp-action-result',data.results.map(r=>r.peer+': '+(r.ok?'valid reply (stratum '+r.stratum+')':r.detail)).join(' · ')+' · Reachability only, not a synchronization guarantee.',data.results.every(r=>r.ok)?'good':'warn');
}));
$('start').addEventListener('click',()=>void action(async()=>{const c=snapshot.config;const ack={};if(c.adjustClock){if(!confirm('Start active clock discipline? This may adjust the system clock frequency. Use only on an authorized timing client.'))return;ack.clock=true;}if(c.fastInitialSync){if(!confirm('Allow one fast initial clock step when the qualified PTP offset is at least '+c.fastInitialThresholdMs+' ms and below 1 second? This may move the system clock forward or backward. Never enable during live production unless discontinuities are acceptable. It will not rearm on automatic PTP recovery.'))return;ack.fastStep=true;}if(c.clockPolicy!=='ptp-only'){if(!confirm('Allow Velvet to start and stop Windows Time using the existing trusted NTP peers '+c.ntpPrimary+(c.ntpSecondary?' and '+c.ntpSecondary:'')+'?'))return;ack.ntp=true;}if(c.allowSharedPorts){if(!confirm('Allow shared UDP 319/320? Delivery may be impaired. Existing processes will not be stopped.'))return;ack.shared=true;}await api('/api/start','POST',ack);value('admin-message','Start requested. Check native engine state.');}));
$('stop').addEventListener('click',()=>void action(async()=>{if(!confirm('Stop the managed clock policy gracefully?'))return;await api('/api/stop','POST');value('admin-message','Graceful stop requested; waiting for confirmation.');}));
$('download').addEventListener('click',()=>void action(async()=>{const res=await fetch('/api/log',{headers:{Authorization:'Bearer '+token}});if(!res.ok)throw Error('Log download failed');const blob=await res.blob(),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=snapshot.log;a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);}));
window.addEventListener('resize',renderHistory);
void refresh();void loadHistory();setInterval(refresh,1000);
