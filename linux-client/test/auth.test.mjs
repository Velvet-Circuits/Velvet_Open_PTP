import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from '../server.mjs';

test('first password setup, cookie-only session, protected API and logout',async()=>{
  let configured=false,valid=null,operations=0;
  const secret='a'.repeat(64);
  const server=createServer({collectFn:async()=>({timestamp:new Date().toISOString()}),managedProfileFn:async()=>null,
    pollMs:50000,adminAvailableFn:async()=>true,adminFn:async(session,action,data)=>{
      if(action==='info')return {code:200,data:{configured,authenticated:valid!==null&&session===valid}};
      if(action==='setup'){
        if(configured)return {code:409,data:{error:'Already configured'}};
        if(data.password!==data.confirmation)return {code:400,data:{error:'Mismatch'}};
        configured=true;valid=secret;return {code:200,data:{session:secret}};
      }
      if(action==='logout'){valid=null;return {code:200,data:{authenticated:false}};}
      if(valid!==null&&session===valid){operations++;return {code:200,data:{ok:true}};}
      return {code:401,data:{error:'Session required'}};
    }});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const addr='http://127.0.0.1:'+server.address().port;
  const post=(action,body,cookie='',origin=addr)=>fetch(addr+'/api/admin/'+action,{method:'POST',headers:{origin,'content-type':'application/json',cookie},body:JSON.stringify(body)});
  try{
    assert.deepEqual(await (await fetch(addr+'/api/admin/info')).json(),{enabled:true,configured:false,authenticated:false});
    assert.equal((await fetch(addr+'/api/status')).status,200);
    assert.equal((await post('apply',{})).status,401);
    assert.equal((await post('setup',{password:'long password',confirmation:'long password'},'','https://evil.example')).status,403);
    assert.equal((await post('setup',{password:'long password',confirmation:'different'})).status,400);
    const setup=await post('setup',{password:'long password',confirmation:'long password'});
    assert.deepEqual(await setup.json(),{authenticated:true});
    const cookie=setup.headers.get('set-cookie').split(';')[0];
    assert.equal((await post('setup',{password:'other password',confirmation:'other password'})).status,409);
    assert.equal((await post('service',{action:'start'},cookie)).status,200);
    assert.equal(operations,1);
    assert.equal((await post('service',{action:'stop'},cookie+'; '+cookie)).status,401);
    assert.equal((await post('logout',{},cookie)).status,200);
    const locked=await post('service',{action:'stop'},cookie);
    assert.equal(locked.status,401);assert.match(locked.headers.get('set-cookie'),/Max-Age=0/);
    assert.equal(operations,1);
    assert.equal((await fetch(addr+'/api/history')).status,200);
  }finally{server.close();server.closeAllConnections();await once(server,'close');}
});
