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
