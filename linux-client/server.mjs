// SPDX-License-Identifier: MIT
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {collect,discoverInterfaces} from './monitor.mjs';
import {defaults,renderProfile} from './model.mjs';
const assets={'/':['index.html','text/html'], '/app.js':['app.js','text/javascript'], '/style.css':['style.css','text/css']};
export function createServer({settings={domain:10,mode:'hardware'},collectFn=collect,discoverFn=discoverInterfaces,pollMs=5000}={}){
  let snapshot=null,history=[],error=null,closed=false,timer;
  async function poll(){try{snapshot=await collectFn(settings);error=null;history.push({timestamp:snapshot.timestamp,offsetNs:snapshot.ptp.offsetNs,systemOffsetNs:snapshot.systemServo?.offsetNs??null});if(history.length>720)history.shift();}catch(e){snapshot=null;error=String(e.message).slice(0,300);history.push({timestamp:new Date().toISOString(),offsetNs:null,systemOffsetNs:null});if(history.length>720)history.shift();}finally{if(!closed)timer=setTimeout(poll,pollMs);}}
  const server=http.createServer(async(req,res)=>{
    const send=(code,type,data)=>{res.writeHead(code,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"});res.end(data);};
    const json=(code,value)=>send(code,'application/json',JSON.stringify(value));
    // Localhost only; prevent DNS rebinding and cross-origin POSTs.
    if(!/^127\.0\.0\.1(?::\d+)?$/.test(req.headers.host??''))return json(403,{error:'Use 127.0.0.1 or an SSH tunnel.'});
    const path=new URL(req.url,'http://127.0.0.1').pathname;
    try{
      if(req.method==='POST'&&path==='/api/profile/preview'){
        if(req.headers.origin!== 'http://'+req.headers.host || req.headers['content-type']!=='application/json')return json(403,{error:'Local browser only'});
        let body='';for await(const chunk of req){body+=chunk;if(body.length>8192)return json(413,{error:'Profile too large'});}
        return json(200,{config:renderProfile(JSON.parse(body))});
      }
      if(req.method!=='GET')return json(405,{error:'Method not allowed'});
      if(path==='/api/status')return json(200,{version:'0.1.0',settings,snapshot,error,pollMs});
      if(path==='/api/history')return json(200,history);
      if(path==='/api/history.csv')return send(200,'text/csv','timestamp,ptp_offset_ns,system_servo_offset_ns\n'+history.map(x=>[x.timestamp,x.offsetNs??'',x.systemOffsetNs??''].join(',')).join('\n'));
      if(path==='/api/interfaces')return json(200,await discoverFn());
      if(path==='/api/defaults')return json(200,defaults);
      if(Object.hasOwn(assets,path)){const [name,type]=assets[path];return send(200,type,await readFile(new URL('./public/'+name,import.meta.url)));}
      return json(404,{error:'Not found'});
    }catch(e){return json(400,{error:String(e.message).slice(0,300)});}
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
