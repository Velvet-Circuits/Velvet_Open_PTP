import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { settingsFromEnv, collect, discoverInterfaces } from './monitor.mjs';
import { readJson } from './admin-broker.mjs';

const VERSION = '0.3.8';
const publicDir = new URL('./public/', import.meta.url);
const ASSETS = new Map([['/', ['index.html', 'text/html; charset=utf-8']], ['/style.css', ['style.css', 'text/css; charset=utf-8']], ['/app.js', ['app.js', 'text/javascript; charset=utf-8']], ['/chart-model.js', ['chart-model.js', 'text/javascript; charset=utf-8']], ['/service-model.js', ['service-model.js', 'text/javascript; charset=utf-8']], ['/admin.js', ['admin.js', 'text/javascript; charset=utf-8']]]);

const local = ip => ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(ip);
const loopbackHost=host=>/^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i.test(host||'');
const COOKIE='velvet_gm_session';
function sessionCookie(req){
  const values=(req.headers.cookie||'').split(';').map(x=>x.trim()).filter(x=>x.startsWith(COOKIE+'='));
  const value=values.length===1?values[0].slice(COOKIE.length+1):'';
  return /^[a-f0-9]{64}$/.test(value)?value:null;
}
function cookieValue(value){return COOKIE+'='+value+'; Path=/api/admin; HttpOnly; SameSite=Strict'+(value?'':'; Max-Age=0');}
function sameOrigin(req){
  return !['cross-site','same-site'].includes(req.headers['sec-fetch-site'])&&(!req.headers.origin||req.headers.origin===`http://${req.headers.host}`);
}
function proxyAdmin(method,path,authorization,body){
  return new Promise(resolve=>{
    const data=body===undefined?null:JSON.stringify(body);
    const req=http.request({socketPath:'/run/velvet-open-ptp-admin.sock',method,path,headers:{...(authorization?{authorization}:{}),...(data?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}:{})},timeout:600000},res=>{
      const chunks=[];let size=0;res.on('data',chunk=>{size+=chunk.length;if(size>131072)res.destroy();else chunks.push(chunk);});
      res.on('end',()=>{try{resolve({code:res.statusCode,data:JSON.parse(Buffer.concat(chunks).toString('utf8'))});}catch{resolve({code:502,data:{error:'Invalid management response.'}});}});
      res.on('error',()=>resolve({code:502,data:{error:'Management response interrupted.'}}));
    });
    req.on('timeout',()=>req.destroy());req.on('error',()=>resolve({code:503,data:{error:'Local management broker unavailable. Check its socket and service.'}}));req.end(data||undefined);
  });
}

// PHC history is independent of dashboard polling. Overlapping journal
// windows backfill real samples that arrived between dashboard polls.
export function mergePhcHistory(previous, snapshot, limit = 360) {
  const active = snapshot.phc;
  if (!active) return previous;
  const matches = p => p.clock === active.clock && p.kind === active.kind;
  const byTime = new Map(previous.filter(matches).map(p => [p.timestamp, p]));
  for (const sample of [...(Array.isArray(snapshot.phcSamples) ? snapshot.phcSamples : []), active]) {
    if (!sample || !matches(sample)) continue;
    const time = Date.parse(sample.sampledAt);
    if (!Number.isFinite(time)) continue;
    const summary = sample.kind === 'summary';
    if (summary ? !Number.isFinite(sample.rmsNs) || sample.rmsNs < 0 || !Number.isFinite(sample.maxNs) || sample.maxNs < sample.rmsNs : sample.kind !== 'individual' || !Number.isFinite(sample.offsetNs)) continue;
    const timestamp = new Date(time).toISOString();
    byTime.set(timestamp, { timestamp, clock: sample.clock, kind: sample.kind, phcOffsetNs: summary ? null : sample.offsetNs, phcRmsNs: summary ? sample.rmsNs : null, phcMaxNs: summary ? sample.maxNs : null });
  }
  return [...byTime.values()].sort((a,b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)).slice(-Math.max(1, limit));
}

export function createMonitorServer({ settings = settingsFromEnv(), collectFn = collect, intervalMs = 10000, maxHistory = 360, maxPhcHistory = Math.max(maxHistory, 1440), adminEnabled = process.env.VELVET_ADMIN_ENABLED === '1', adminProxy=proxyAdmin, adminPort=8789 } = {}) {
  let latest = null, history = [], phcHistory = [], collecting = false, closed = false, timer = null, lastFailure = null;
  let interfaceCache=null,interfaceAt=0,interfaceScan=null;
  async function poll() {
    if (collecting || closed) return;
    collecting = true;
    try {
      latest = await collectFn(settings);
      lastFailure = null;
      phcHistory = mergePhcHistory(phcHistory, latest, maxPhcHistory);
      // Do not duplicate the same phc2sys sample as a new measurement.
      const lastPhcTime = history.slice().reverse().find(x => x.phcSampledAt)?.phcSampledAt;
      const phc = latest.phc?.sampledAt && latest.phc.sampledAt !== lastPhcTime ? latest.phc : null;
      history.push({ timestamp: latest.timestamp, ntpLastOffsetUs: latest.ntp?.available && latest.ntp?.synchronized && Number.isFinite(latest.ntp.lastOffsetSec) ? latest.ntp.lastOffsetSec * 1e6 : null, phcOffsetNs: phc?.offsetNs ?? null, phcRmsNs: phc?.rmsNs ?? null, phcMaxNs: phc?.maxNs ?? null, phcSampledAt: phc?.sampledAt ?? null });
      if (history.length > maxHistory) history = history.slice(-maxHistory);
    } catch (e) { lastFailure = String(e.message || e).slice(0, 300); }
    finally { collecting = false; if (!closed) timer = setTimeout(poll, intervalMs); }
  }
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" };
  const server = http.createServer(async (req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { ...headers, 'Content-Type': type }); res.end(req.method === 'HEAD' ? undefined : body); };
    const json = (code, value) => send(code, 'application/json; charset=utf-8', JSON.stringify(value));
    let path;
    try { path = new URL(req.url, 'http://localhost').pathname; } catch { return json(400, { error: 'Malformed request' }); }
    if(path.startsWith('/api/admin/')){
      const isLocal=local(req.socket.remoteAddress)&&loopbackHost(req.headers.host);
      const info={enabled:adminEnabled,local:isLocal,port:adminPort};
      const session=sessionCookie(req),authorization=session?`Bearer ${session}`:undefined;
      const action=path.slice('/api/admin'.length);
      if(action==='/info'&&req.method==='GET'){
        if(!adminEnabled||!isLocal)return json(200,info);
        if(!sameOrigin(req))return json(403,{error:'Cross-origin management requests are not allowed.'});
        try{
          const reply=await adminProxy('GET','/auth/status',authorization);
          if(reply.code!==200)return json(reply.code,reply.data);
          return json(200,{...info,setupRequired:reply.data.setupRequired===true,authenticated:reply.data.authenticated===true});
        }catch{return json(503,{error:'Local management broker unavailable.'});}
      }
      if(!adminEnabled||!isLocal)return json(403,{error:'Management is disabled or requires a local SSH tunnel.'});
      if(!sameOrigin(req))return json(403,{error:'Cross-origin management requests are not allowed.'});
      const authAction=['/auth/setup','/auth/login','/auth/logout'].includes(action);
      if(!((req.method==='GET'&&action==='/config')||(req.method==='POST'&&(authAction||['/preview','/apply','/rollback','/service'].includes(action)))))return json(404,{error:'Unknown management operation.'});
      if(!authAction&&!session)return json(401,{error:'Administrator login required.'});
      try{
        const body=req.method==='POST'?await readJson(req):undefined;
        const reply=await adminProxy(req.method,action,authorization,body);
        if(authAction&&reply.code===200){
          if(action==='/auth/logout'){res.setHeader('Set-Cookie',cookieValue(''));return json(200,{authenticated:false});}
          if(typeof reply.data.session!=='string'||!/^[a-f0-9]{64}$/.test(reply.data.session))return json(502,{error:'Invalid authentication response.'});
          res.setHeader('Set-Cookie',cookieValue(reply.data.session));
          return json(200,{authenticated:true});
        }
        if(!authAction&&reply.code===401)res.setHeader('Set-Cookie',cookieValue(''));
        return json(reply.code,reply.data);
      }catch{return json(400,{error:'Invalid management request.'});}
    }
    if (!['GET', 'HEAD'].includes(req.method)) { res.setHeader('Allow', 'GET, HEAD'); return json(405, { error: 'Read-only monitoring API' }); }
    if (path === '/api/status') return json(latest ? 200 : 503, { version: VERSION, mode: 'read-only', grandmasterUnit: settings.service || null, collecting, lastFailure, intervalMs, snapshot: latest });
    if (path === '/api/history') return json(200, { points: history, phcPoints: phcHistory });
    if (path === '/api/health') return json(latest && !lastFailure ? 200 : 503, { version: VERSION, ready: Boolean(latest && !lastFailure), lastSample: latest?.timestamp ?? null });
    if(path==='/api/interfaces'){
      try{if(!interfaceCache||Date.now()-interfaceAt>30000){if(!interfaceScan)interfaceScan=discoverInterfaces().then(rows=>{interfaceCache=rows;interfaceAt=Date.now();return rows;}).finally(()=>{interfaceScan=null;});await interfaceScan;}return json(200,{interfaces:interfaceCache});}catch{return json(503,{error:'Network interface discovery unavailable.'});}
    }
    const asset = ASSETS.get(path);
    if (!asset) return json(404, { error: 'Not found' });
    try { return send(200, asset[1], await readFile(new URL(asset[0], publicDir))); }
    catch { return json(500, { error: 'Asset unavailable' }); }
  });
  server.on('listening', poll);
  server.on('close', () => { closed = true; clearTimeout(timer); });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const host = process.env.VELVET_LISTEN_HOST || '127.0.0.1';
  const port = Number(process.env.VELVET_LISTEN_PORT || 8788);
  const intervalMs = Number(process.env.VELVET_POLL_MS || 10000);
  const adminPort=Number(process.env.VELVET_ADMIN_PORT||8789),adminEnabled=process.env.VELVET_ADMIN_ENABLED==='1';
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !Number.isInteger(intervalMs) || intervalMs < 5000 || intervalMs > 300000) throw Error('Invalid listen port or poll interval');
  const server = createMonitorServer({ intervalMs, adminEnabled, adminPort });
  server.listen(port, host, () => console.log(`Velvet Open PTP Grandmaster ${VERSION} listening on http://${host}:${port} (read-only)`));
  let adminServer;
  if(adminEnabled&&Number.isInteger(adminPort)&&adminPort>=1024&&adminPort<=65535&&adminPort!==port){
    adminServer=http.createServer(server.listeners('request')[0]);
    adminServer.on('error',()=>console.error('Loopback administration listener could not start.'));
    adminServer.listen(adminPort,'127.0.0.1',()=>console.log(`Local management UI: http://127.0.0.1:${adminPort}`));
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {adminServer?.close();server.close(() => process.exit(0));});
}
