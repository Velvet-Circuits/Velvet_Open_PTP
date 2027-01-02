// SPDX-License-Identifier: MIT
// Password verifiers belong in the protected Program Files installation.
// The password is never used as a bearer credential or written to disk.
import fs from 'node:fs/promises';
import {randomBytes,scrypt,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const derive=promisify(scrypt);
const file=path.join(path.dirname(fileURLToPath(import.meta.url)),'admin-password.json');
const opts={N:65536,r:8,p:1,maxmem:128*1024*1024};
const valid=p=>typeof p==='string'&&p.length>=8&&Buffer.byteLength(p,'utf8')<=512;
export async function makeVerifier(password){
  if(!valid(password))throw Error('Use at least 8 characters and at most 512 UTF-8 bytes.');
  const salt=randomBytes(32);
  return {version:1,salt:salt.toString('hex'),hash:(await derive(password,salt,32,opts)).toString('hex')};
}
export function checkVerifier(v){
  if(v?.version!==1||typeof v.salt!=='string'||!/^[a-f0-9]{64}$/.test(v.salt)||typeof v.hash!=='string'||!/^[a-f0-9]{64}$/.test(v.hash))throw Error('Invalid administrator password verifier. Reset it using the elevated launcher.');
  return v;
}
export async function readVerifier(){return checkVerifier(JSON.parse(await fs.readFile(file,'utf8')));}
export class AdminAuth {
  constructor(verifier,{now=()=>performance.now()}={}){
    this.verifier=checkVerifier(verifier);this.now=now;this.sessions=new Map();this.next=0;this.busy=false;this.failures=0;
  }
  async login(password){
    if(this.busy||this.now()<this.next)throw Error('Please wait before retrying administrator login.');
    if(!valid(password))throw Error('Incorrect administrator password.');
    this.busy=true;
    try{
      const hash=await derive(password,Buffer.from(this.verifier.salt,'hex'),32,opts);
      if(!timingSafeEqual(hash,Buffer.from(this.verifier.hash,'hex'))){
        this.failures++;this.next=this.now()+Math.min(30000,1000*2**Math.min(this.failures-1,5));throw Error('Incorrect administrator password.');
      }
      this.failures=0;this.next=0;
      for(const [key,until] of this.sessions)if(until<=this.now())this.sessions.delete(key);
      while(this.sessions.size>=32)this.sessions.delete(this.sessions.keys().next().value);
      const token=randomBytes(32).toString('hex');this.sessions.set(token,this.now()+8*3600000);return token;
    }finally{this.busy=false;}
  }
  authorized(header){
    if(typeof header!=='string'||!/^Bearer [a-f0-9]{64}$/.test(header))return false;
    const token=header.slice(7),until=this.sessions.get(token);
    if(!until||until<=this.now()){this.sessions.delete(token);return false;}
    return true;
  }
  logout(header){if(typeof header==='string')this.sessions.delete(header.slice(7));}
}
// Only the elevated installed launcher invokes this command, using an anonymous
// stdin pipe. No password in process arguments, environment, URLs or console logs.
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    if(process.argv.length!==3||process.argv[2]!=='--set-password')throw Error('Use the elevated Velvet password setup/reset command.');
    let input='';for await(const chunk of process.stdin){input+=chunk;if(input.length>1024)throw Error('Password input too large');}
    const verifier=await makeVerifier(JSON.parse(input));
    const temp=file+'.'+randomBytes(8).toString('hex')+'.tmp';
    try{await fs.writeFile(temp,JSON.stringify(verifier)+'\n',{flag:'wx',mode:0o600});await fs.rename(temp,file);}
    finally{await fs.unlink(temp).catch(()=>{});}
  }catch(e){console.error(e.message);process.exitCode=1;}
}
