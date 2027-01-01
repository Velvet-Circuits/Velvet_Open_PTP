// SPDX-License-Identifier: MIT
// Identical Windows/Linux history math and rendering. Values on the wire are ns.
export const OFFSET_SCALES_NS=Object.freeze([10000,50000,100000,500000,1000000]);
export const TOLERANCES_NS=Object.freeze([10000,25000,50000,100000,250000,500000,1000000]);
export const DEFAULT_SCALE_NS=500000;
export const DEFAULT_TOLERANCE_NS=10000;
const upper=(a,n)=>{let l=0,r=a.length;while(l<r){const m=(l+r)>>>1;if(a[m]<=n)l=m+1;else r=m;}return l;};
const median=a=>a.length?(a[(a.length-1)>>1]+a[a.length>>1])/2:null;
export function qualityStats(absolute){
  absolute.sort((a,b)=>a-b);
  const count=absolute.length,p=q=>count?absolute[Math.ceil(q*count)-1]:null;
  return {medianAbsNs:median(absolute),p95Ns:p(.95),p99Ns:p(.99),
    withinNs:Object.fromEntries([...new Set([...OFFSET_SCALES_NS,...TOLERANCES_NS])].map(n=>[n,upper(absolute,n)]))};
}
// Trailing signed median of ORIGINAL samples, not bucket peaks. Gaps, session/segment
// changes, backward timestamps and explicitly invalid samples reset the window.
// Bound memory even for unusual high-rate/corrupt streams; return unavailable until
// another complete 60 s window is observed.
export class RollingMedian {
  constructor({windowMs=60000,maxGapMs=15000,maxSamples=8192}={}){
    this.windowMs=windowMs;this.maxGapMs=maxGapMs;this.maxSamples=maxSamples;this.epoch=0;this.reset();
  }
  reset(){this.items=[];this.sorted=[];this.start=null;this.last=null;this.identity=null;this.epoch++;}
  add(time,n,identity){
    if(!Number.isFinite(time)||!Number.isFinite(n)){this.reset();return {ns:null,epoch:this.epoch};}
    if(this.last!==null&&(time<this.last||time-this.last>this.maxGapMs||identity!==this.identity))this.reset();
    this.start??=time;this.last=time;this.identity=identity;
    while(this.items.length&&this.items[0].t<time-this.windowMs){
      const old=this.items.shift();this.sorted.splice(upper(this.sorted,old.n)-1,1);
    }
    if(this.items.length>=this.maxSamples){this.reset();this.start=this.last=time;this.identity=identity;}
    this.items.push({t:time,n});this.sorted.splice(upper(this.sorted,n),0,n);
    return {ns:time-this.start>=this.windowMs?median(this.sorted):null,epoch:this.epoch};
  }
}
// Bucket retains extrema and the most extreme signed sample. Trend is the
// last *observed* trailing median in the bucket, never averaged downsampled data.
export function addEnvelope(v,n,time,identity,trend=null){
  if(!v)v={minNs:n,maxNs:n,offsetNs:n,count:0,identity,mixedSession:false,firstMs:time,lastMs:time,trendNs:null,trendEpoch:null};
  v.minNs=Math.min(v.minNs,n);v.maxNs=Math.max(v.maxNs,n);v.count++;
  if(Math.abs(n)>Math.abs(v.offsetNs))v.offsetNs=n;
  if(v.identity!==identity)v.mixedSession=true;
  if(time<v.lastMs||time-v.lastMs>15000)v.mixedSession=true;
  if(time>=v.lastMs){v.lastMs=time;v.trendNs=trend?.ns??null;v.trendEpoch=trend?.epoch??null;}
  return v;
}
export function chartBounds(points,key,scale){
  const valid=points.filter(p=>Number.isFinite(p[key]?.minNs)&&Number.isFinite(p[key]?.maxNs));
  if(!valid.length)return null;
  let min=Math.min(...valid.map(p=>p[key].minNs)),max=Math.max(...valid.map(p=>p[key].maxNs));
  if(key!=='delay'){
    const bound=OFFSET_SCALES_NS.includes(scale)?scale:Math.max(1000,Math.abs(min),Math.abs(max));
    return [-bound,bound];
  }
  const pad=Math.max(1000,(max-min)*.12);return [min>=0?Math.max(0,min-pad):min-pad,max+pad];
}
const value=n=>Number.isFinite(n)?(n/1000).toFixed(2)+' µs':'—';
const pct=(n,total)=>total&&Number.isFinite(n)?(100*n/total).toFixed(1)+'%':'—';
export function qualityText(s,tolerance){
  if(!s?.count)return 'No valid samples';
  const within=s.withinNs?.[tolerance];
  return s.count.toLocaleString()+' samples · Mean '+value(s.meanNs)+' · Median |offset| '+value(s.medianAbsNs)+' · RMS '+value(s.rmsNs)+' · P95 '+value(s.p95Ns)+' · P99 '+value(s.p99Ns)+' · Peak |offset| '+value(s.maxNs)+' · Within ±'+tolerance/1000+' µs: '+pct(within,s.count);
}
export function renderQualitySummary(el,s,tolerance){
  const doc=el.ownerDocument;
  if(!s?.count){el.replaceChildren();el.textContent='No valid samples';return;}
  const grid=doc.createElement('div');grid.className='precision-grid';
  const within=s.withinNs?.[tolerance];
  for(const [label,v] of [['Median |offset|',value(s.medianAbsNs)],['RMS',value(s.rmsNs)],['P95 |offset|',value(s.p95Ns)],['Within ±'+tolerance/1000+' µs',pct(within,s.count)]]){
    const cell=doc.createElement('div'),name=doc.createElement('span'),val=doc.createElement('strong');
    name.textContent=label;val.textContent=v;cell.append(name,val);grid.append(cell);
  }
  const note=doc.createElement('p');note.className='muted';
  note.textContent=s.count.toLocaleString()+' valid samples'+(s.invalid?' · '+s.invalid.toLocaleString()+' invalid':'')+' · Mean '+value(s.meanNs)+' · P99 |offset| '+value(s.p99Ns)+' · Peak |offset| '+value(s.maxNs);
  el.replaceChildren(grid,note);
}
export function scaleText(data,key,scale){
  if(!data?.stats?.[key]?.count)return 'No valid samples in this interval.';
  const s=data.stats[key];
  if(!OFFSET_SCALES_NS.includes(scale))return 'Auto scale · all measured extrema visible.';
  const inRange=s.withinNs?.[scale];
  if(!Number.isFinite(inRange))return 'Fixed scale ±'+scale/1000+' µs.';
  const outside=s.count-inRange;
  return 'Fixed scale ±'+scale/1000+' µs · '+outside.toLocaleString()+' sample'+(outside===1?'':'s')+' outside scale'+(outside?' (triangles indicate clipped extrema; statistics retain every sample).':'.');
}
const COLORS={ptp:'#57d6a0',system:'#b7a3ff',ntp:'#f6bf66',delay:'#b7a3ff'};
export function drawHistoryChart(canvas,data,key,{scale=DEFAULT_SCALE_NS,tolerance=DEFAULT_TOLERANCE_NS,trend=true}={}){
  const r=canvas.getBoundingClientRect(),w=r.width,h=r.height;if(w<80||h<60)return;
  const dpr=Math.min(globalThis.devicePixelRatio||1,2);canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);
  const ctx=canvas.getContext('2d');ctx.scale(dpr,dpr);ctx.font='11px system-ui';ctx.fillStyle='#a3a6b8';
  const points=(data?.points??[]).filter(p=>Number.isFinite(p[key]?.minNs)&&Number.isFinite(p[key]?.maxNs));
  const bounds=chartBounds(points,key,scale);
  if(!bounds){ctx.textAlign='center';ctx.fillText('No valid samples in this interval',w/2,h/2);return;}
  const [min,max]=bounds,from=Date.parse(data.from),to=Date.parse(data.to),l=62,right=w-12,t=12,b=h-26;
  if(!(to>from&&right>l&&b>t))return;
  const x=time=>l+(time-from)/(to-from)*(right-l),y=n=>b-(n-min)/(max-min)*(b-t),color=COLORS[key];
  const clipY=n=>Math.min(b,Math.max(t,y(n)));
  const line=(x1,y1,x2,y2)=>{ctx.beginPath();ctx.moveTo(x1,y1);ctx.lineTo(x2,y2);ctx.stroke();};
  ctx.save();ctx.beginPath();ctx.rect(l,t,right-l,b-t);ctx.clip();
  if(key!=='delay'&&TOLERANCES_NS.includes(tolerance)){
    ctx.fillStyle='rgba(87,214,160,.09)';ctx.fillRect(l,clipY(tolerance),right-l,clipY(-tolerance)-clipY(tolerance));
    ctx.strokeStyle='rgba(87,214,160,.45)';ctx.setLineDash([3,4]);
    if(tolerance<max){line(l,y(tolerance),right,y(tolerance));line(l,y(-tolerance),right,y(-tolerance));}
    ctx.setLineDash([]);
  }
  for(let i=0;i<5;i++){const n=min+(max-min)*i/4;ctx.strokeStyle=key!=='delay'&&i===2?'#555c6d':'#2a2d3b';line(l,y(n),right,y(n));}
  let previous=null;
  for(const p of points){
    const time=Date.parse(p.timestamp),v=p[key],px=x(time),py=y(v.offsetNs);
    const contiguous=previous&&time-previous.time<=data.bucketMs*1.01&&!v.mixedSession&&!previous.v.mixedSession&&v.identity===previous.v.identity&&(key==='delay'||v.trendEpoch===previous.v.trendEpoch)&&v.firstMs-previous.v.lastMs<=15000&&v.firstMs>=previous.v.lastMs;
    ctx.strokeStyle=color;ctx.lineWidth=1;ctx.globalAlpha=.5;line(px,y(v.minNs),px,y(v.maxNs));ctx.globalAlpha=1;
    if(contiguous)line(previous.x,previous.y,px,py);
    if(v.offsetNs>=min&&v.offsetNs<=max){ctx.fillStyle=color;ctx.fillRect(px-1,py-1,2,2);}
    if(key!=='delay'){
      // Draw a visible marker at the boundary, not a falsely clamped time series.
      ctx.fillStyle='#f6bf66';
      for(const [outside,yy,dir] of [[v.maxNs>max,t,1],[v.minNs<min,b,-1]])if(outside){
        ctx.beginPath();ctx.moveTo(px,yy+dir);ctx.lineTo(px-3,yy+dir*6);ctx.lineTo(px+3,yy+dir*6);ctx.closePath();ctx.fill();
      }
    }
    previous={v,time,x:px,y:py};
  }
  if(trend&&key!=='delay'){
    ctx.strokeStyle='#e9e9f2';ctx.lineWidth=1.8;previous=null;
    for(const p of points){const v=p[key],time=Date.parse(p.timestamp);
      if(!Number.isFinite(v.trendNs)||v.mixedSession){previous=null;continue;}
      const px=x(time),py=y(v.trendNs);
      if(previous&&time-previous.time<=data.bucketMs*1.01&&v.identity===previous.v.identity&&v.trendEpoch===previous.v.trendEpoch)line(previous.x,previous.y,px,py);
      else if(v.trendNs>=min&&v.trendNs<=max){ctx.fillStyle='#e9e9f2';ctx.fillRect(px-1,py-1,2,2);}
      previous={v,time,x:px,y:py};
    }
  }
  ctx.restore();ctx.globalAlpha=1;ctx.fillStyle='#a3a6b8';ctx.textAlign='right';
  for(let i=0;i<5;i++){const n=min+(max-min)*i/4,u=n/1000;ctx.fillText(Math.abs(u)>=10000?u.toExponential(1):u.toFixed(Math.abs(u)<10?1:0),l-7,y(n)+4);}
  const long=to-from>86400000,label=ms=>new Date(ms).toLocaleString(undefined,long?{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}:{hour:'2-digit',minute:'2-digit'});
  for(let i=0;i<3;i++){ctx.textAlign=i===0?'left':i===2?'right':'center';ctx.fillText(label(from+(to-from)*i/2),l+(right-l)*i/2,h-5);}
}
