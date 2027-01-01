import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {HistoryArchive,rangeFor,readHistory,summarizeHistory,csvRow,historyRanges} from '../history.mjs';
const now=Date.parse('2026-12-30T12:15:00Z');
const sample=(offsetNs,extra={})=>({kind:'sample',source:'ptp',valid:true,offsetNs,delayNs:35000,freqPpb:-72000,session:'a',segment:1,...extra});
async function temp(t){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'velvet-history-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;}
async function records(dir,range=rangeFor(10,now)){const rows=[];for await(const r of readHistory(dir,range))rows.push(r);return rows;}
test('supported ranges and exact sample statistics',async()=>{
  for(const n of historyRanges)assert.equal(rangeFor(String(n),now).to-rangeFor(n,now).from,n*60000);
  assert.throws(()=>rangeFor('11',now));assert.throws(()=>rangeFor('x',now));
  const range=rangeFor(10,now),at=(ms,r)=>({...r,timestamp:new Date(range.from+ms).toISOString()});
  const data=await summarizeHistory([at(0,sample(-3000)),at(1000,sample(4000)),at(1500,sample(-12000)),at(1600,sample(123,{valid:false})),at(2000,sample(0,{delayNs:0})),at(3000,sample(2e9)),at(4000,sample(1000,{session:'b'})),at(4500,sample(2000,{session:'c'})),at(600001,sample(0))],range);
  const s=data.stats.ptp;assert.equal(s.count,5);assert.equal(s.invalid,3);assert.equal(s.maxNs,12000);assert.equal(s.p95Ns,12000);assert.equal(s.p99Ns,12000);assert.equal(s.overTarget,1);assert.equal(s.rmsNs,Math.sqrt((9e6+16e6+144e6+1e6+4e6)/5));assert.equal(s.delayMeanNs,35000);
  assert.equal(data.points[1].ptp.minNs,-12000);assert.equal(data.points[1].ptp.maxNs,4000);assert.equal(data.points.at(-1).mixedSession,true);assert.ok(data.events.some(r=>r.event==='invalid_ptp_sample'));
});
test('durable archive, restart, partial-line recovery and retention',async t=>{
  const dir=await temp(t),file=path.join(dir,'2026-12-30T12.jsonl'),old=path.join(dir,'2026-12-22T01.jsonl');
  await fs.writeFile(old,'old\n');await fs.writeFile(path.join(dir,'unrelated.log'),'retain');
  let archive=new HistoryArchive(dir,{now:()=>now});archive.enqueue(sample(-2200));archive.enqueue({kind:'event',event:'engine_started'});await archive.flush();
  assert.equal(archive.status().dropped,0);assert.equal((await records(dir)).length,2);await assert.rejects(fs.stat(old),{code:'ENOENT'});assert.equal(await fs.readFile(path.join(dir,'unrelated.log'),'utf8'),'retain');
  await fs.appendFile(file,'{"partial":');archive=new HistoryArchive(dir,{now:()=>now});archive.enqueue(sample(1800,{session:'next'}));await archive.flush();
  const result=await records(dir);assert.equal(result.length,3);assert.equal(result.at(-1).session,'next');
  assert.equal((await records(dir,rangeFor(10,now-3600000))).length,0);
});
test('archive bounded queue, hourly cap and errors never throw into telemetry',async t=>{
  const dir=await temp(t),a=new HistoryArchive(dir,{now:()=>now,maxPending:1,maxHourBytes:1});
  for(let i=0;i<20;i++)a.enqueue(sample(i));await a.flush();assert.equal(a.status().dropped,20);assert.ok(a.status().error);
  const file=path.join(dir,'not-a-directory');await fs.writeFile(file,'x');const fail=new HistoryArchive(file,{now:()=>now});fail.enqueue(sample(1));await fail.flush();assert.equal(fail.status().dropped,1);
});
test('CSV preserves numeric sign and escapes formula-like text',()=>{
  const row=csvRow({...sample(-4000),timestamp:new Date(now).toISOString(),detail:'=SUM(1,2)'});
  assert.match(row,/,-4000,/);assert.ok(row.includes("\"'=SUM(1,2)\""));
});
test('dashboard script and required element IDs',async()=>{
  const html=await fs.readFile(new URL('../public/index.html',import.meta.url),'utf8'),js=await fs.readFile(new URL('../public/app.js',import.meta.url),'utf8');
  for(const [,id] of js.matchAll(/\$\('([^']+)'\)/g))assert.ok(html.includes('id="'+id+'"'),'Missing '+id);
  for(const id of ['offset-chart','delay-chart','ptpStats','delayStats','historyEvents','archive-status','metric-offset','metric-p95','metric-delay','metric-domain','metric-port','servo-fields'])assert.ok(html.includes('id="'+id+'"'),'Missing '+id);
  const {spawnSync}=await import('node:child_process');const {fileURLToPath}=await import('node:url');
  const check=spawnSync(process.execPath,['--check',fileURLToPath(new URL('../public/app.js',import.meta.url))],{encoding:'utf8'});assert.equal(check.status,0,check.stderr);
});
