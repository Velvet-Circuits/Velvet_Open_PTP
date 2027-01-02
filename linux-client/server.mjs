// SPDX-License-Identifier: MIT
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {collect,discoverInterfaces} from './monitor.mjs';
import {defaults,renderProfile} from './model.mjs';
import {managementAvailable,adminRequest,getManagedProfile,managedSnapshot} from './admin.mjs';
import {historyDirectory,rangeFor,readHistory,summarizeHistory,csvHeader,csvRow} from './history.mjs';
const cookieName='velvet_ptp_admin';
const cookieAttrs='; Path=/api/admin; HttpOnly; SameSite=Strict';
const sessionPattern=/^[0-9a-f]{64}$/;
function sessionCookie(headers){
  const values=(headers.cookie??'').split(';').map(x=>x.trim()).filter(x=>x.startsWith(cookieName+'=')).map(x=>x.slice(cookieName.length+1));
  return values.length===1&&sessionPattern.test(values[0])?values[0]:null;
}
const assets={'/':['index.html','text/html'], '/app.js':['app.js','text/javascript'], '/history-view.mjs':['history-view.mjs','text/javascript'], '/style.css':['style.css','text/css']};
export function createServer({settings={domain:10,mode:'hardware'},collectFn=collect,discoverFn=discoverInterfaces,pollMs=1000,adminFn=adminRequest,managedProfileFn=getManagedProfile,managedCollectFn=managedSnapshot,adminAvailableFn=managementAvailable,historyDir=historyDirectory}={}){
  let snapshot=null,history=[],error=null,closed=false,timer;
  let liveSettings=settings,lastSample=null,profileKey='';
  async function poll(){try{const profile=await managedProfileFn();const key=profile?JSON.stringify(profile):'';if(key!==profileKey){history=[];lastSample=null;profileKey=key;}liveSettings=profile?{domain:profile.domain,mode:profile.timestamping,clockPolicy:profile.clockPolicy??'ptp-only',managed:true}:settings;snapshot=profile?await managedCollectFn(profile):await collectFn(settings);error=null;
      // The managed engine archives native servo samples independently of the web service.
      if(!profile&&snapshot.timestamp!==lastSample){history.push(snapshot);lastSample=snapshot.timestamp;if(history.length>720)history.shift();}
    }catch(e){snapshot=null;error=String(e.message).slice(0,300);}finally{if(!closed)timer=setTimeout(poll,liveSettings.managed?pollMs:Math.max(pollMs,5000));}}
  function* monitorRecords(range){for(const s of history){const t=Date.parse(s.timestamp);if(t<range.from||t>range.to)continue;
    if(Number.isFinite(s.ptp?.offsetNs))yield {kind:'sample',source:'ptp',timestamp:s.timestamp,offsetNs:s.ptp.offsetNs,delayNs:s.ptp.pathDelayNs,domain:s.ptp.domain,timestamping:s.mode};
    if(Number.isFinite(s.systemServo?.offsetNs))yield {kind:'sample',source:'system',timestamp:s.systemServo.timestamp??s.timestamp,...s.systemServo};
  }}
  const records=range=>liveSettings.managed?readHistory(historyDir,range):monitorRecords(range);
  const server=http.createServer(async(req,res)=>{
    const send=(code,type,data)=>{res.writeHead(code,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"});res.end(data);};
    const json=(code,value)=>send(code,'application/json',JSON.stringify(value));
    // Localhost only; prevent DNS rebinding and cross-origin POSTs.
    if(!/^127\.0\.0\.1(?::\d+)?$/.test(req.headers.host??''))return json(403,{error:'Use 127.0.0.1 or an SSH tunnel.'});
    const url=new URL(req.url,'http://127.0.0.1'),path=url.pathname;
    try{
      const clearCookie=()=>res.setHeader('Set-Cookie',cookieName+'='+cookieAttrs+'; Max-Age=0');
      if(req.method==='GET'&&path==='/api/admin/info'){
        if(!await adminAvailableFn())return json(200,{enabled:false,configured:false,authenticated:false});
        const reply=await adminFn(sessionCookie(req.headers),'info',{});
        if(reply.code!==200)return json(reply.code,{error:'Administration unavailable; check local broker or reset the password.'});
        if(!reply.data.authenticated&&sessionCookie(req.headers))clearCookie();
        return json(200,{enabled:true,configured:reply.data.configured===true,authenticated:reply.data.authenticated===true});
      }
      if(req.method==='POST'&&['/api/admin/setup','/api/admin/login','/api/admin/logout','/api/admin/status','/api/admin/apply','/api/admin/service'].includes(path)){
        if(req.headers.origin!=='http://'+req.headers.host||req.headers['content-type']!=='application/json')return json(403,{error:'Local browser only'});
        const action=path.slice('/api/admin/'.length),session=sessionCookie(req.headers);
        if(['status','apply','service'].includes(action)&&!session)return json(401,{error:'Management session required.'});
        let body='';for await(const chunk of req){body+=chunk;if(body.length>8192)return json(413,{error:'Request too large'});}
        let data;try{data=JSON.parse(body);}catch{return json(400,{error:'Invalid JSON request'});}
        if(action==='logout')clearCookie();
        const reply=await adminFn(session,action,data);
        if(reply.code===401&&session)clearCookie();
        if(['setup','login'].includes(action)&&reply.code===200){
          const issued=reply.data.session;
          if(typeof issued!=='string'||!sessionPattern.test(issued))return json(502,{error:'Invalid management response'});
          res.setHeader('Set-Cookie',cookieName+'='+issued+cookieAttrs);
          return json(200,{authenticated:true});
        }
        return json(reply.code,reply.data);
      }
      if(req.method==='POST'&&path==='/api/profile/preview'){
        if(req.headers.origin!== 'http://'+req.headers.host || req.headers['content-type']!=='application/json')return json(403,{error:'Local browser only'});
        let body='';for await(const chunk of req){body+=chunk;if(body.length>8192)return json(413,{error:'Profile too large'});}
        return json(200,{config:renderProfile(JSON.parse(body))});
      }
      if(req.method!=='GET')return json(405,{error:'Method not allowed'});
      if(path==='/api/status')return json(200,{version:'0.2.9',settings:liveSettings,snapshot,error,pollMs});
      if(path==='/api/history'){
        const range=rangeFor(url.searchParams.get('minutes'));
        return json(200,{...await summarizeHistory(records(range),range),persistent:!!liveSettings.managed});
      }
      if(path==='/api/history.csv'){
        const range=rangeFor(url.searchParams.get('minutes'));
        const archive=records(range);
        async function* csv(){yield csvHeader;for await(const r of archive)yield csvRow(r);}
        res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="velvet-linux-client.csv"','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
        await pipeline(Readable.from(csv()),res);return;
      }
      if(path==='/api/interfaces')return json(200,await discoverFn());
      if(path==='/api/defaults')return json(200,defaults);
      if(Object.hasOwn(assets,path)){const [name,type]=assets[path];return send(200,type,await readFile(new URL('./public/'+name,import.meta.url)));}
      return json(404,{error:'Not found'});
    }catch(e){if(res.headersSent){res.destroy();return;}return json(400,{error:String(e.message).slice(0,300)});}
  });
  server.on('close',()=>{closed=true;clearTimeout(timer);});
  void poll();return server;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const domain=Number(process.env.VELVET_CLIENT_DOMAIN??10);
  const mode=process.env.VELVET_CLIENT_TIMESTAMPING??'hardware';
  const socket=process.env.VELVET_CLIENT_SOCKET??'/run/velvet-ptp-client/ptp4lro';
  const servoUnit=process.env.VELVET_CLIENT_SERVO_UNIT??'velvet-ptp-client-phc.service';
  if(!Number.isInteger(domain)||domain<0||domain>127||!['hardware','software'].includes(mode)||!socket.startsWith('/run/')||!/^[-a-zA-Z0-9_.@]+\.service$/.test(servoUnit))throw Error('Invalid monitoring settings');
  createServer({settings:{domain,mode,socket,servoUnit}}).listen(Number(process.env.PORT??8790),'127.0.0.1',()=>console.log('Velvet Linux Client: http://127.0.0.1:'+String(process.env.PORT??8790)));
}
