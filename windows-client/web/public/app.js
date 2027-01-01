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
function chart(id,data,key,color){
  const c=$(id),r=c.getBoundingClientRect();if(r.width<30)return;
  const dpr=Math.min(window.devicePixelRatio||1,2),w=r.width,h=r.height;c.width=Math.round(w*dpr);c.height=Math.round(h*dpr);
  const ctx=c.getContext('2d');ctx.scale(dpr,dpr);ctx.font='11px system-ui';ctx.fillStyle='#a3a6b8';
  const points=(data?.points||[]).filter(p=>p[key]&&Number.isFinite(p[key].minNs)&&Number.isFinite(p[key].maxNs));
  if(!points.length){ctx.textAlign='center';ctx.fillText('No valid samples in this interval',w/2,h/2);return;}
  const from=Date.parse(data.from),to=Date.parse(data.to),l=55,right=w-12,t=12,b=h-25;
  let min=Math.min(...points.map(p=>p[key].minNs/1000)),max=Math.max(...points.map(p=>p[key].maxNs/1000));
  if(key==='ptp'||key==='ntp'){max=Math.max(1,Math.abs(min),Math.abs(max));min=-max;}else{const padding=Math.max(1,(max-min)*.12);min=Math.max(0,min-padding);max+=padding;}
  const x=time=>l+(time-from)/(to-from)*(right-l),y=ns=>b-(ns/1000-min)/(max-min)*(b-t);
  ctx.textAlign='right';for(let i=0;i<5;i++){const v=min+(max-min)*i/4,yy=y(v*1000);ctx.strokeStyle='#2a2d3b';ctx.beginPath();ctx.moveTo(l,yy);ctx.lineTo(right,yy);ctx.stroke();ctx.fillText(Math.abs(v)>=10000?v.toExponential(1):v.toFixed(Math.abs(v)<10?1:0),l-7,yy+4);}
  ctx.save();ctx.beginPath();ctx.rect(l,t,right-l,b-t);ctx.clip();
  ctx.strokeStyle=color;ctx.lineWidth=1.2;let previous=null;
  for(const p of points){const time=Date.parse(p.timestamp),v=p[key],xx=x(time),yy=y(v.offsetNs);ctx.globalAlpha=.5;ctx.beginPath();ctx.moveTo(xx,y(v.minNs));ctx.lineTo(xx,y(v.maxNs));ctx.stroke();ctx.globalAlpha=1;
    const session=key==='ntp'?p.ntpSession:p.session,segment=key==='ntp'?null:p.segment,mixed=key==='ntp'?p.ntpMixedSession:p.mixedSession;
    if(previous&&time-previous.time<=data.bucketMs*1.01&&!mixed&&!previous.mixed&&session===previous.session&&segment===previous.segment){ctx.beginPath();ctx.moveTo(previous.x,previous.y);ctx.lineTo(xx,yy);ctx.stroke();}
    ctx.fillStyle=color;ctx.fillRect(xx-1,yy-1,2,2);previous={time,x:xx,y:yy,session,segment,mixed};}
  ctx.restore();ctx.globalAlpha=1;ctx.fillStyle='#a3a6b8';const long=to-from>86400000;
  const label=ms=>new Date(ms).toLocaleString(undefined,long?{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}:{hour:'2-digit',minute:'2-digit'});
  for(let i=0;i<3;i++){ctx.textAlign=i===0?'left':i===2?'right':'center';ctx.fillText(label(from+(to-from)*i/2),l+(right-l)*i/2,h-5);}
}
function renderHistory(){
  chart('offset-chart',historyData,'ptp','#57d6a0');chart('ntp-chart',historyData,'ntp','#f2c56b');chart('delay-chart',historyData,'delay','#b7a3ff');
  if(!historyData)return;
  const s=historyData.stats.ptp,n=historyData.stats.ntp;
  value('ntpStats',n?.count?'NTP samples '+n.count+' · Mean '+fmtNs(n.meanNs)+' · RMS '+fmtNs(n.rmsNs)+' · Max |phase| '+fmtNs(n.maxNs):'No verified NTP phase samples');
  value('historyInfo',String(s.count)+' valid samples · '+s.invalid+' invalid · '+(historyData.first?'Observed '+new Date(historyData.first).toLocaleString()+' – '+new Date(historyData.last).toLocaleString():'No archived data for this interval'));
  value('ptpStats',s.count?'Mean '+fmtNs(s.meanNs)+' · RMS '+fmtNs(s.rmsNs)+' · P95 '+fmtNs(s.p95Ns)+' · P99 '+fmtNs(s.p99Ns)+' · Max |offset| '+fmtNs(s.maxNs)+' · '+s.overTarget+' > 10 µs':'No valid samples');
  value('delayStats',s.count?'Mean '+fmtNs(s.delayMeanNs)+' · Min '+fmtNs(s.delayMinNs)+' · Max '+fmtNs(s.delayMaxNs):dash);
  const ppm=n=>Number.isFinite(n)?number(n/1000,3,' ppm'):dash;
  value('driftStats',s.count?'Mean '+ppm(s.freqMeanPpb)+' · Min '+ppm(s.freqMinPpb)+' · Max '+ppm(s.freqMaxPpb):dash);
  rows('historyEvents',historyData.events.map(e=>[new Date(e.timestamp).toLocaleString(),(e.event||'').replaceAll('_',' '),e.kind==='sample'?'Offset '+fmtNs(e.offsetNs)+' · delay '+fmtNs(e.delayNs):typeof e.detail==='object'?JSON.stringify(e.detail):e.detail]),3);
}
async function loadHistory(){
  clearTimeout(historyTimer);historyAbort?.abort();const controller=new AbortController();historyAbort=controller;
  const minutes=Number($('historyRange').value);
  try{const res=await fetch('/api/history?minutes='+minutes,{signal:controller.signal});const data=await res.json();if(!res.ok)throw Error(data.error||'History unavailable');if(historyAbort!==controller)return;historyData=data;renderHistory();}
  catch(e){if(e.name!=='AbortError'&&historyAbort===controller)value('historyInfo','History: '+e.message,'warn');}
  finally{if(historyAbort===controller){historyTimer=setTimeout(loadHistory,minutes<=60?10000:60000);}}
}
$('historyRange').addEventListener('change',()=>{historyData=null;renderHistory();for(const id of ['ptpStats','delayStats','driftStats','ntpStats'])value(id,dash);rows('historyEvents',[],3);value('historyInfo','Loading selected interval…');void loadHistory();});
$('historyExport').addEventListener('click',async()=>{
  if(!token||exportBusy)return;exportBusy=true;updateButtons();clearTimeout(historyTimer);historyAbort?.abort();historyAbort=null;
  try{const res=await fetch('/api/history.csv?minutes='+$('historyRange').value,{headers:{Authorization:'Bearer '+token}});if(!res.ok)throw Error('CSV export failed (HTTP '+res.status+'); retry shortly');const blob=await res.blob(),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='velvet-windows-client.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);}
  catch(e){value('historyInfo',e.message,'warn');}finally{exportBusy=false;updateButtons();historyTimer=setTimeout(loadHistory,2000);}
});
function setAdapters(inv,selected){const list=inv?.adapters||[],key=JSON.stringify(list.map(a=>[a.guid,a.name,a.status,a.description]));if(key!==inventoryKey||!initialized){inventoryKey=key;const opts=[new Option('Select a connected adapter','')];for(const a of list){const opt=new Option(`${a.name} · ${a.description} (${a.status})`,a.guid);opt.disabled=a.status!=='Up';opts.push(opt);}if(selected&&!list.some(a=>a.guid===selected)){opts.push(new Option(`Saved adapter ${selected} (not in inventory)`,selected));} $('adapter').replaceChildren(...opts);}if(selected!==undefined)$('adapter').value=selected;}
function showPolicy(){const automatic=$('policy').value!=='ptp-only';$('ntp-profile').hidden=!automatic;$('adapter').required=$('policy').value!=='ntp-only';$('ntp-primary').required=automatic;if(automatic)$('mode').value='adjust';}
function loadConfig(c){setAdapters(snapshot?.inventory,c.interfaceGuid);$('domain').value=c.domain;$('mode').value=c.adjustClock?'adjust':'monitor';$('timestamp-mode').value=c.legacyTimestamp?'legacy':'precise';$('shared').checked=c.allowSharedPorts;$('policy').value=c.clockPolicy||'ptp-only';$('ntp-primary').value=c.ntpPrimary||'';$('ntp-secondary').value=c.ntpSecondary||'';$('loss-seconds').value=c.lossSeconds??30;$('recovery-seconds').value=c.recoverySeconds??60;showPolicy();dirty=false;initialized=true;}
function updateButtons(){const enabled=!!token&&!actionBusy&&!!snapshot;const stopped=snapshot?.state==='stopped';for(const el of $('config-form').elements)el.disabled=!enabled||!stopped;$('start').disabled=!enabled||!stopped||dirty||(snapshot?.config.clockPolicy!=='ntp-only'&&(!snapshot?.config.interfaceGuid||snapshot?.inventory?.preflightAvailable!==true));$('stop').disabled=!enabled||!(snapshot?.state==='running'||(snapshot?.policy?.active&&snapshot?.policy?.phase!=='stopping'));$('scan').disabled=!enabled;$('download').disabled=!enabled||!snapshot?.log;$('historyExport').disabled=!enabled||exportBusy;}
function render(s){snapshot=s;const t=s.telemetry||{},p=t.sample,inv=s.inventory,actual=s.policy?.active?s.policy.config:(s.runConfig||s.config),fresh=t.fresh&&p?.valid&&p.ageMs<=5000;const tone=s.state==='uncertain'?'bad':s.state==='running'?(fresh?'good':'warn'):s.state==='stopped'?'': 'warn';
  const pol=s.policy||{},ntp=pol.ntp,hasPolicy=pol.active,ntpWriter=hasPolicy&&pol.writer==='ntp';
  value('overall',hasPolicy?(pol.phase==='fault'?'HANDOVER BLOCKED':ntpWriter?(ntp?.status||'NTP ACQUIRING'):pol.phase==='ptp'?t.quality:pol.phase.toUpperCase()):s.state==='running'?t.quality:s.state.toUpperCase(),hasPolicy&&ntpWriter?(ntp?.valid?'good':'warn'):tone);value('clock-state',s.nativeState==='stopped'?'STOPPED':t.state?t.state.toUpperCase():'WAITING',tone);value('engine-state',s.state.toUpperCase(),tone);
  value('sample-status',`${s.message}${t.ageMs!==null&&t.ageMs!==undefined?` · Last native status ${(t.ageMs/1000).toFixed(1)} s ago`:''}`);
  value('metric-offset',fresh?number(p.offsetUs,2,' µs'):dash,fresh?'good':undefined);value('offset-note',fresh?'Fresh client-reported estimate':t.ageMs>5000||p?.ageMs>5000?'Last sample is stale':'Awaiting valid path-delay estimate');value('metric-delay',fresh?number(p.delayUs,2,' µs'):dash);value('metric-drift',t.fresh&&p&&p.ageMs<=5000?number(p.driftPpm,3,' ppm'):dash);value('metric-uptime',duration(s.uptimeMs));value('metric-mode',ntpWriter?'NTP · PTP '+(s.nativeState==='running'?'monitor only':'stopped'):s.nativeState==='stopped'?'No managed PTP engine':s.runConfig?(s.runConfig.adjustClock?'Clock adjustment enabled':'Monitor only'):'No managed engine');
  value('clock-source',hasPolicy?(pol.writer==='ntp'?'NTP · Windows Time':pol.writer==='ptp'?'PTP · adjustment enabled':pol.writer==='uncertain'?'Clock ownership uncertain':'No managed writer · holdover'):s.state==='running'||s.state==='stopping'?(s.runConfig?.adjustClock?'PTP · adjustment enabled':'PTP · monitor only'):s.state==='uncertain'?'Clock writer uncertain':'No managed clock writer');
  const a=s.historyArchive;value('archive-status',a?(a.error?'Archive warning: '+a.error+' · '+a.dropped+' dropped':'Persistent archive · 7 days · '+a.pending+' queued'):'Archive unavailable',a?.error?'warn':undefined);
  fields('ptp-fields',[['Port state',t.fresh?t.state:dash],['Grandmaster identity',t.fresh?t.master:dash],['Domain',actual.domain],['Transport','UDP / IPv4'],['Delay mechanism','E2E'],['Slave → master',fresh?number(p.slaveToMasterUs,2,' µs'):dash],['Master → slave',fresh?number(p.masterToSlaveUs,2,' µs'):dash],['Native sample timestamp',p?.timestamp]]);
  fields('policy-fields',[['Policy',hasPolicy?pol.config?.clockPolicy:s.config.clockPolicy],['Phase',pol.phase],['Clock writer',hasPolicy?pol.writer:s.nativeState==='running'&&s.runConfig?.adjustClock?'ptp':'none'],['PTP candidate',pol.candidateMaster],['Candidate duration',hasPolicy?number(pol.candidateSeconds,0,' s'):dash],['Loss timer',hasPolicy?number(pol.lossSeconds,0,' s'):dash],['NTP source',ntp?.source],['NTP status',ntp?.status],['NTP stratum',ntp?.stratum],['NTP last good sync',number(ntp?.ageSeconds,1,' s')],['NTP phase offset',fmtNs(ntp?.offsetNs)],['NTP root dispersion',fmtNs(ntp?.rootDispersionNs)]]);
  value('ntp-configured',inv?.ntpConfig?'Existing Windows configuration: '+inv.ntpConfig.type+' · '+inv.ntpConfig.peers+(inv.ntpConfig.policyPresent?' · Group policy present':''):'Refresh Windows inventory to see existing NTP peers');
  fields('clock-fields',[['Windows Time service',inv?.w32time],['Elevated management',yes(inv?.elevated)],['Adjustment disabled',yes(inv?.clock?.disabled)],['Clock correction',number(inv?.clock?.ppm,3,' ppm')],['Nominal increment',inv?.clock?.increment],['Current adjustment',inv?.clock?.adjustment],['Inventory sampled',inv?.sampledAt]]);
  const adapter=inv?.adapters?.find(a=>a.guid===actual.interfaceGuid);fields('adapter-fields',[['Name',adapter?.name],['Interface',adapter?.description],['Link',adapter?.status],['Speed',adapter?.speed],['Driver',adapter?.driver],['Interface GUID',actual.interfaceGuid]]);
  fields('timestamp-fields',[['Active timestamping','Software only'],['Reported API mode',t.timestamp?.mode],['Reported time source',t.timestamp?.source],['Timestamp location',t.timestamp?.timestamp_site],['Hardware enabled by client','No']]);
  rows('listeners',(inv?.listeners||[]).map(x=>[x.address,x.port,x.pid,x.process]),4);
  $('inventory-warning').hidden=!(inv?.warnings?.length);value('inventory-warning',(inv?.warnings||[]).join(' · '),'warn');
  fields('engine-fields',[['State',s.message],['PID',s.pid],['Mode',s.nativeState==='stopped'?dash:s.runConfig?.adjustClock===true?'Active clock discipline':s.runConfig?'Monitor only':dash],['Exit code',s.exitCode],['Last error',s.lastError]]);
  const rx=t.rx||{};fields('rx-fields',[['Interval',number(typeof rx.ms==='number'?rx.ms/1000:null,2,' s')],['UDP 319',rx.udp319],['UDP 320',rx.udp320],['Sync',rx.sync],['Follow_Up',rx.follow],['Completed pairs',rx.pairs],['Reordered',rx.reordered],['Duplicates / late',rx.duplicate===undefined?dash:`${rx.duplicate} / ${rx.late}`],['Version / domain skipped',rx.version_skip===undefined?dash:`${rx.version_skip} / ${rx.domain_skip}`],['Pending slots',rx.pending_slots]]);
  fields('recovery-fields',[['Recovery messages',t.recoveryCount],['Rejected delay candidates',t.rejectedDelayCount],['Expired / evicted pairs',rx.expired===undefined?dash:`${rx.expired} / ${rx.evicted}`],['Superseded pairs',rx.superseded],['Diagnostic trace dropped',rx.trace_dropped],['Last engine error',s.lastError]]);
  textLog('caps',(t.caps||[]).join('\n')||'No capability report yet.');value('log-name',s.log||'No run log');textLog('log-lines',(t.lines||[]).join('\n')||'Waiting for engine output…');
  if(!initialized)loadConfig(s.config);else setAdapters(inv,$('adapter').value||s.config.interfaceGuid);updateButtons();
}
async function api(url,method='GET',data){const options={method,headers:{}};if(token)options.headers.Authorization='Bearer '+token;if(method==='POST'){options.headers['Content-Type']='application/json';options.body=JSON.stringify(data||{});}const res=await fetch(url,options);const value=await res.json();if(!res.ok)throw Error(value.error||`HTTP ${res.status}`);return value;}
async function refresh(){if(busy)return;busy=true;try{render(await api('/api/status'));}catch(e){value('overall','DISCONNECTED','bad');value('sample-status',e.message);for(const id of ['metric-offset','metric-delay','metric-drift'])value(id,dash);snapshot=null;updateButtons();}finally{busy=false;}}
async function action(work){if(actionBusy)return;actionBusy=true;updateButtons();try{await work();}catch(e){value('admin-message',e.message,'bad');}finally{actionBusy=false;updateButtons();void refresh();}}
$('unlock').addEventListener('submit',e=>{e.preventDefault();void action(async()=>{token=$('token').value.trim();try{await api('/api/unlock','POST');}catch(e){token='';throw e;} $('token').value='';$('unlock-card').hidden=true;$('admin-panel').hidden=false;value('admin-state','UNLOCKED','good');value('admin-message','Administrator controls unlocked.');try{await api('/api/inventory','POST');}catch(e){value('admin-message',e.message,'warn');}});});
$('lock').addEventListener('click',()=>{token='';$('admin-panel').hidden=true;$('unlock-card').hidden=false;value('admin-state','LOCKED');value('admin-message','Controls locked. A running engine is unaffected.');updateButtons();});
$('scan').addEventListener('click',()=>void action(async()=>{await api('/api/inventory','POST');value('admin-message','Windows inventory refreshed.');}));
$('config-form').addEventListener('input',()=>{dirty=true;showPolicy();updateButtons();});
$('restore').addEventListener('click',()=>{if(snapshot){loadConfig(snapshot.config);updateButtons();}});
$('config-form').addEventListener('submit',e=>{e.preventDefault();void action(async()=>{const c=await api('/api/config','POST',{interfaceGuid:$('adapter').value,domain:Number($('domain').value),adjustClock:$('mode').value==='adjust',legacyTimestamp:$('timestamp-mode').value==='legacy',allowSharedPorts:$('shared').checked,clockPolicy:$('policy').value,ntpPrimary:$('ntp-primary').value,ntpSecondary:$('ntp-secondary').value,lossSeconds:Number($('loss-seconds').value),recoverySeconds:Number($('recovery-seconds').value)});loadConfig(c);value('admin-message','Configuration saved; no engine started.','good');});});
$('start').addEventListener('click',()=>void action(async()=>{const c=snapshot.config;const ack={};if(c.adjustClock){if(!confirm('Start active clock discipline? This may slew or step the system clock. Use only on an authorized timing client.'))return;ack.clock=true;}if(c.clockPolicy!=='ptp-only'){if(!confirm('Allow Velvet to start and stop Windows Time using the existing trusted NTP peers '+c.ntpPrimary+(c.ntpSecondary?' and '+c.ntpSecondary:'')+'?'))return;ack.ntp=true;}if(c.allowSharedPorts){if(!confirm('Allow shared UDP 319/320? Delivery may be impaired. Existing processes will not be stopped.'))return;ack.shared=true;}await api('/api/start','POST',ack);value('admin-message','Start requested. Check native engine state.');}));
$('stop').addEventListener('click',()=>void action(async()=>{if(!confirm('Stop the managed clock policy gracefully?'))return;await api('/api/stop','POST');value('admin-message','Graceful stop requested; waiting for confirmation.');}));
$('download').addEventListener('click',()=>void action(async()=>{const res=await fetch('/api/log',{headers:{Authorization:'Bearer '+token}});if(!res.ok)throw Error('Log download failed');const blob=await res.blob(),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=snapshot.log;a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);}));
window.addEventListener('resize',renderHistory);
void refresh();void loadHistory();setInterval(refresh,1000);
