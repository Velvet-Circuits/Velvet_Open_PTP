import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createAdminManager } from './admin-manager.mjs';
import { createPasswordAuth } from './admin-auth.mjs';

export async function readJson(req, limit=16384) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||'')) throw Error('Expected JSON request.');
  const chunks=[];let size=0;
  for await(const chunk of req){ size+=chunk.length; if(size>limit)throw Error('Request too large.'); chunks.push(chunk); }
  const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if(!body||typeof body!=='object'||Array.isArray(body))throw Error('Expected JSON object.');return body;
}
export function createBroker({auth=createPasswordAuth(),manager=createAdminManager()}={}) {
  const server=http.createServer(async(req,res)=>{
    const send=(code,data)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
    const supplied=(req.headers.authorization||'').match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    const method=req.method,path=req.url;
    if(path.startsWith('/auth/')){
      try{
        if(method==='GET'&&path==='/auth/status')return send(200,await auth.status(supplied));
        if(method==='POST'&&['/auth/setup','/auth/login','/auth/logout'].includes(path)){
          let body;try{body=await readJson(req);}catch{return send(400,{error:'Invalid authentication request.'});}
          if(path==='/auth/logout'){auth.logout(supplied);return send(200,{authenticated:false});}
          const reply=await auth.authenticate(path.split('/').pop(),body,supplied);
          return send(reply.code,reply.data);
        }
        return send(404,{error:'Unknown authentication operation.'});
      }catch{return send(503,{error:'Administrator credentials unavailable. Check the local setup or reset procedure.'});}
    }
    if(!auth.authenticated(supplied))return send(401,{error:'Administrator login required.'});
    try{
      if(method==='GET'&&path==='/config')return send(200,await manager.status());
      if(method!=='POST'||!['/preview','/apply','/rollback','/service'].includes(path))return send(404,{error:'Unknown management operation.'});
      const body=await readJson(req);
      return send(200,await manager[path.slice(1)](body));
    }catch(error){return send(400,{error:String(error.message||error).slice(0,500)});}
  });
  // Reject network listening in the deployed invocation: only inherited Unix FD.
  server.requestTimeout=15000;server.headersTimeout=10000;
  return server;
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
  if(Number(process.env.LISTEN_PID)!==process.pid||Number(process.env.LISTEN_FDS)!==1)throw Error('Requires systemd Unix socket activation.');
  createBroker().listen({fd:3});
}
