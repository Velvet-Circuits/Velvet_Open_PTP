import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import {AdminAuth,readVerifier} from './admin-auth.mjs';
import { Manager } from './manager.mjs';
import {rangeFor,readHistory,summarizeHistory,csvHeader,csvRow} from './history.mjs';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';

const HERE=path.dirname(fileURLToPath(import.meta.url));
const assets=new Map([['/',['index.html','text/html; charset=utf-8']],['/app.js',['app.js','text/javascript; charset=utf-8']],['/history-view.mjs',['history-view.mjs','text/javascript; charset=utf-8']],['/overview.mjs',['overview.mjs','text/javascript; charset=utf-8']],['/style.css',['style.css','text/css; charset=utf-8']]]);
function send(res,status,value) {res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));}
function validToken(header,token) {if(typeof header!=='string'||!header.startsWith('Bearer '))return false;const a=Buffer.from(header.slice(7)),b=Buffer.from(token);return a.length===b.length&&timingSafeEqual(a,b);}
async function body(req) {
  if(!(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))throw Error('Use application/json');
  let text='';for await(const chunk of req){text+=chunk.toString();if(text.length>16384)throw Error('Request body too large');}
  const parsed=JSON.parse(text||'{}');if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('Expected JSON object');return parsed;
}
export function createServer({manager,token,auth,port=8791,publicDir=path.join(HERE,'public')}) {
  // token injection is retained only for existing isolated server unit tests.
  const authorized=header=>auth?auth.authorized(header):typeof token==='string'&&validToken(header,token);
  let archiveBusy=false;
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const expected=`127.0.0.1:${server.address()?.port??port}`;
    if(req.headers.host!==expected||req.socket.remoteAddress!=='127.0.0.1'){send(res,403,{error:'Localhost only; use the exact 127.0.0.1 URL'});return;}
    if(req.headers.origin&&req.headers.origin!==`http://${expected}`){send(res,403,{error:'Cross-origin requests are not allowed'});return;}
    let url;try {url=new URL(req.url,`http://${expected}`);}catch{send(res,400,{error:'Invalid URL'});return;}
    try {
      if(req.method==='GET'&&assets.has(url.pathname)) {const [name,type]=assets.get(url.pathname);const content=await fs.readFile(path.join(publicDir,name));res.writeHead(200,{'Content-Type':type});res.end(content);return;}
      if(req.method==='GET'&&url.pathname==='/api/status') {send(res,200,manager.snapshot());return;}
      if(req.method==='GET'&&(url.pathname==='/api/history'||url.pathname==='/api/history.csv')){
        const csv=url.pathname.endsWith('.csv');
        if(csv&&!authorized(req.headers.authorization)){send(res,401,{error:'Administrator login required'});return;}
        const range=rangeFor(url.searchParams.get('minutes'));
        if(archiveBusy){send(res,429,{error:'Another archive query is running; retry shortly'});return;}
        archiveBusy=true;
        const controller=new AbortController();res.once('close',()=>controller.abort());
        try{
          const records=readHistory(manager.archive.directory,range,{signal:controller.signal});
          if(csv){
            res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="velvet-windows-client.csv"'});
            async function* rows(){yield csvHeader;for await(const r of records)yield csvRow(r);}
            await pipeline(Readable.from(rows()),res,{signal:controller.signal});
          }else{
            const data=await summarizeHistory(records,range);if(!res.destroyed)send(res,200,{...data,archive:manager.archive.status()});
          }
        }finally{archiveBusy=false;}
        return;
      }
      if(!url.pathname.startsWith('/api/')) {send(res,404,{error:'Not found'});return;}
      if(req.method==='POST'&&url.pathname==='/api/unlock'&&auth){
        if(req.headers.origin!==`http://${expected}`){send(res,403,{error:'Same-origin login required'});return;}
        const input=await body(req);
        try{send(res,200,{token:await auth.login(input.password)});}catch(e){send(res,401,{error:e.message});}return;
      }
      // Local dashboard remains read-only without an authenticated in-memory session.
      if(!authorized(req.headers.authorization)){send(res,401,{error:'Administrator login required'});return;}
      if(req.method==='GET'&&url.pathname==='/api/log'){
        if(!manager.log){send(res,404,{error:'No current run log'});return;}
        const info=await fs.stat(manager.log);res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Content-Disposition':`attachment; filename="${path.basename(manager.log)}"`,'Content-Length':info.size});
        if(!info.size){res.end();return;}const stream=createReadStream(manager.log,{start:0,end:info.size-1});stream.on('error',()=>res.destroy());stream.pipe(res);return;
      }
      if(req.method!=='POST'){send(res,405,{error:'Method not allowed'});return;}
      const input=await body(req);
      if(url.pathname==='/api/lock'){auth?.logout(req.headers.authorization);send(res,200,{ok:true});return;}
      if(url.pathname==='/api/unlock'){send(res,200,{ok:true});return;}
      if(url.pathname==='/api/inventory'){send(res,200,await manager.refresh());return;}
      if(url.pathname==='/api/config'){send(res,200,await manager.save(input));return;}
      if(url.pathname==='/api/windows-time/plan'){if(Object.keys(input).length)throw Error('Save the NTP profile first');send(res,200,await manager.planWindowsTime());return;}
      if(url.pathname==='/api/windows-time/configure'){send(res,200,await manager.configureWindowsTime(input));return;}
      if(url.pathname==='/api/windows-time/probe'){if(Object.keys(input).length)throw Error('Save the NTP profile first');send(res,200,await manager.probeWindowsTime());return;}
      if(url.pathname==='/api/start'){send(res,202,await manager.start(input));return;}
      if(url.pathname==='/api/stop'){send(res,202,await manager.requestStop());return;}
      send(res,404,{error:'Not found'});
    } catch(e) {if(!res.headersSent)send(res,400,{error:String(e.message||e).slice(0,1000)});else res.destroy();}
  });
  server.requestTimeout=30000;server.headersTimeout=10000;
  return server;
}

async function main(){
  if(process.platform!=='win32')throw Error('The Windows client management server requires Windows. Unit tests can run on any platform.');
  const port=Number(process.env.VELVET_PTP_PORT||8791);if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid VELVET_PTP_PORT');
  const engine=path.resolve(process.env.VELVET_PTP_ENGINE||path.join(HERE,'..','ptpd.exe'));
  const dataDir=path.resolve(process.env.VELVET_PTP_DATA||path.join(process.env.LOCALAPPDATA||HERE,'Velvet','OpenPTP','WindowsClient'));
  const auth=new AdminAuth(await readVerifier());
  const manager=new Manager({dataDir,webDir:HERE,engine});await manager.init();
  const lock=path.join(dataDir,'management.lock');
  let handle;try {handle=await fs.open(lock,'wx',0o600);await handle.writeFile(String(process.pid)+'\n');await handle.close();}catch(e){if(e.code==='EEXIST')throw Error(`Management lock exists: ${lock}. Verify that previous server AND ptpd are stopped before removing a stale lock manually.`);throw e;}
  const server=createServer({manager,auth,port});
  try {await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});}
  catch(e){await fs.unlink(lock).catch(()=>{});throw e;}
  console.log(`Velvet Open PTP Windows Client\nDashboard: http://127.0.0.1:${port}\nAdministrator access: use your configured password\nEngine: ${engine}\nData: ${dataDir}\nEngine is NOT started automatically.`);
  const timer=setInterval(()=>void manager.pollLog(),500);
  // Policy ticks never overlap, and never rely on the browser being open.
  const policyTimer=setInterval(()=>void manager.tickPolicy().catch(e=>{manager.lastError='Clock policy: '+e.message;}),2000);
  void manager.refresh().catch(e=>{manager.lastError='Initial inventory: '+e.message;});
  let closing=false;
  async function shutdown(){
    if(closing)return;closing=true;
    if(manager.policyStartPending&&!manager.policy.active){console.error('Clock policy preflight is running; retry shutdown after it finishes.');closing=false;return;}
    if(manager.policy.active){try{await manager.requestStop();}catch(e){console.error('Clock policy stop not confirmed: '+e.message);closing=false;return;}}
    else if(manager.state==='running')try{manager.requestStop();}catch{}
    for(let i=0;i<150&&['running','starting','stopping','configuring'].includes(manager.state);i++) {if(manager.state==='running'&&i===5)try{manager.requestStop();}catch{};await new Promise(r=>setTimeout(r,100));}
    if(manager.state!=='stopped'){console.error('Engine exit not confirmed. Management server remains running; no forced termination. Check the dashboard and retry.');closing=false;return;}
    clearInterval(timer);clearInterval(policyTimer);await manager.pollLog().catch(()=>{});await manager.archive.flush();await new Promise(resolve=>server.close(resolve));await fs.unlink(lock).catch(e=>console.error('Could not remove management lock: '+e.message));process.exitCode=0;
  }
  process.on('SIGINT',()=>void shutdown());process.on('SIGTERM',()=>void shutdown());
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(e.message);process.exitCode=1;});
