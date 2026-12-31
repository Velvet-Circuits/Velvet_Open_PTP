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
