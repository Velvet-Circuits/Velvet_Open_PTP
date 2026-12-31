import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {once} from 'node:events';

test('Windows private-console Ctrl+C stops only a harmless probe gracefully',{skip:process.platform!=='win32',timeout:45000},async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'velvet-console-probe-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const script=path.join(path.dirname(fileURLToPath(import.meta.url)),'native-supervisor.ps1');
 const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script,'-Directory',dir],{windowsHide:true,stdio:['pipe','pipe','pipe']});
 let output='',errors='',requested=false;child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stderr.on('data',d=>errors+=d);child.stdout.on('data',d=>{output+=d;});
 const exited=once(child,'close');
 const poll=setInterval(async()=>{if(requested)return;try{const log=await fs.readFile(path.join(dir,'probe.log'),'utf8');if(log.includes('PROBE_READY')){requested=true;child.stdin.write('stop\n');}}catch{}},100);
 try {const [code]=await exited;assert.equal(code,0,errors+'\n'+output);assert.match(output,/STARTED \d+/);assert.match(output,/STOP_SENT/);assert.match(output,/EXIT 0/);assert.match(await fs.readFile(path.join(dir,'probe.log'),'utf8'),/PROBE_GRACEFUL_EXIT/);} finally {clearInterval(poll);child.stdin.end();}
});

test('Windows confirmed pre-launch failures never claim a native child was started',{skip:process.platform!=='win32',timeout:45000},async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'velvet-launch-refusal-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const here=path.dirname(fileURLToPath(import.meta.url));
 const attempts=[
  ['-File',path.join(here,'native-supervisor.ps1'),'-Directory',dir,'-FailBeforeLaunch'],
  ['-File',path.join(here,'..','Run-Engine.ps1'),'-Engine',path.join(dir,'missing.exe'),'-InterfaceGuid','{11111111-2222-3333-4444-555555555555}','-Domain','10','-Log',path.join(dir,'refused.log')]
 ];
 for(const args of attempts){
  const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',...args],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  let output='',errors='';child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>errors+=d);
  const [code]=await once(child,'close');assert.equal(code,1,errors+'\\n'+output);assert.match(output,/^NOT_STARTED\r?$/m);assert.doesNotMatch(output,/^STARTED /m);
 }
});
