import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { readFile, lstat, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

export const PASSWORD_FILE='/var/lib/velvet-open-ptp-admin/admin-password.json';
const derive=promisify(scrypt);
const options={N:65536,r:8,p:2,maxmem:96*1024*1024};
const validPassword=p=>typeof p==='string'&&p.length>=12&&Buffer.byteLength(p,'utf8')<=256;
const fingerprint=/^[0-9a-f]{64}$/;
export function createPasswordAuth({file=PASSWORD_FILE,now=()=>performance.now(),idleMs=30*60*1000,lifetimeMs=12*60*60*1000}={}){
  const sessions=new Map();
  let attempts=[],working=false;
  async function record(){
    try{
      const stat=await lstat(file);
      if(!stat.isFile()||stat.isSymbolicLink()||(process.platform!=='win32'&&(stat.mode&0o777)!==0o600)||(process.getuid?.()===0&&stat.uid!==0))throw Error('Invalid credential file permissions.');
      const value=JSON.parse(await readFile(file,'utf8'));
      if(value.version!==1||!fingerprint.test(value.salt)||!fingerprint.test(value.hash)||typeof value.salt!=='string'||typeof value.hash!=='string')throw Error('Invalid credential file.');
      return value;
    }catch(error){if(error.code==='ENOENT')return null;throw error;}
  }
  async function hash(password,salt){return derive(password,Buffer.from(salt,'hex'),32,options);}
  function prune(){
    const t=now();
    for(const [id,s] of sessions)if(t-s.last>=idleMs||t-s.created>=lifetimeMs)sessions.delete(id);
  }
  function authenticated(id){
    prune();
    if(typeof id!=='string'||!fingerprint.test(id)||!sessions.has(id))return false;
    sessions.get(id).last=now();return true;
  }
  function issue(previous){
    sessions.delete(previous);prune();
    while(sessions.size>=64)sessions.delete(sessions.keys().next().value);
    const id=randomBytes(32).toString('hex'),t=now();
    sessions.set(id,{created:t,last:t});return id;
  }
  async function status(id){const configured=!!await record();return {setupRequired:!configured,authenticated:configured&&authenticated(id)};}
  async function authenticate(action,body,previous){
    if(working)return {code:429,data:{error:'Authentication busy. Try again shortly.'}};
    const t=now();attempts=attempts.filter(x=>t-x<60000);
    if(attempts.length>=5)return {code:429,data:{error:'Too many attempts. Try again in one minute.'}};
    working=true;
    try{
      const saved=await record(),p=body.password;
      if(action==='setup'){
        if(saved)return {code:409,data:{error:'Administrator password already configured.'}};
        if(!validPassword(p)||p!==body.confirmPassword)return {code:400,data:{error:'Use matching passwords of at least 12 characters (at most 256 UTF-8 bytes).'}};
        const salt=randomBytes(32).toString('hex'),value=await hash(p,salt);
        // A root-only state directory and exclusive creation prevent overwrite.
        await writeFile(file,JSON.stringify({version:1,salt,hash:value.toString('hex')})+'\n',{mode:0o600,flag:'wx'});
        sessions.clear();
      }else if(action==='login'){
        if(!saved)return {code:409,data:{error:'Set the administrator password first.'}};
        if(!validPassword(p)||!timingSafeEqual(await hash(p,saved.salt),Buffer.from(saved.hash,'hex'))){
          attempts.push(now());return {code:401,data:{error:'Incorrect administrator password.'}};
        }
      }else return {code:404,data:{error:'Unknown authentication operation.'}};
      attempts=[];
      return {code:200,data:{authenticated:true,session:issue(previous)}};
    }finally{working=false;}
  }
  return {status,authenticate,authenticated,logout:id=>sessions.delete(id)};
}
