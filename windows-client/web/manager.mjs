import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { Telemetry } from './telemetry.mjs';
import { HistoryArchive } from './history.mjs';

const exec = promisify(execFile);
export const DEFAULT_CONFIG = Object.freeze({interfaceGuid:'',domain:10,adjustClock:false,legacyTimestamp:false,allowSharedPorts:false});
const guidPattern = /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i;
export function validateConfig(value, requireAdapter=false) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k=>!(k in DEFAULT_CONFIG))) throw Error('Invalid configuration object');
  const c={...DEFAULT_CONFIG,...value};
  if (typeof c.interfaceGuid!=='string' || (c.interfaceGuid!=='' && (!guidPattern.test(c.interfaceGuid)||c.interfaceGuid==='{00000000-0000-0000-0000-000000000000}')) || (requireAdapter && !c.interfaceGuid)) throw Error('Select a valid adapter GUID');
  if (!Number.isInteger(c.domain)||c.domain<0||c.domain>127) throw Error('Domain must be an integer from 0 to 127');
  for(const key of ['adjustClock','legacyTimestamp','allowSharedPorts']) if(typeof c[key]!=='boolean') throw Error(`${key} must be a boolean`);
  return {...c,interfaceGuid:c.interfaceGuid.toUpperCase()};
}
export function checkPreflight(config, inventory, acknowledgements={}) {
  const c=validateConfig(config,true);
  if (!inventory || !Array.isArray(inventory.adapters)||!Array.isArray(inventory.ptpd)||!Array.isArray(inventory.listeners)) throw Error('Windows inventory unavailable; cannot safely start');
  if(inventory.preflightAvailable===false) throw Error('Windows adapter or UDP ownership inventory incomplete; cannot safely start. Check diagnostics and run from an authorized Windows session.');
  const a=inventory.adapters.filter(x=>x.guid?.toUpperCase()===c.interfaceGuid);
  if(a.length!==1||a[0].status!=='Up') throw Error('Select a connected adapter');
  if(inventory.ptpd.length) throw Error('Another ptpd instance is running; stop it normally first');
  if(c.adjustClock && (!inventory.elevated || inventory.w32time!=='Stopped')) throw Error('Clock adjustment requires elevation and Windows Time stopped explicitly');
  if(c.adjustClock && acknowledgements.clock!==true) throw Error('Explicit clock adjustment confirmation required');
  if(inventory.listeners.length && !c.allowSharedPorts) throw Error('UDP ports 319/320 are occupied; no action taken');
  if(c.allowSharedPorts && acknowledgements.shared!==true) throw Error('Explicit shared-port confirmation required');
  return c;
}
function parseLines(stream, onLine) {
  let pending='';
  stream.setEncoding('utf8'); stream.on('data',x=>{ pending+=x; let i; while((i=pending.indexOf('\n'))>=0) { const s=pending.slice(0,i).trimEnd(); pending=pending.slice(i+1); onLine(s); } if(pending.length>32768) pending=pending.slice(-32768); });
  stream.on('end',()=>{if(pending)onLine(pending.trimEnd());});
}
export class Manager {
  constructor({dataDir,webDir,engine,inspect,launch,clock=()=>performance.now()}) {
    this.dataDir=dataDir;this.webDir=webDir;this.engine=engine;this.clock=clock;this.configFile=path.join(dataDir,'config.json');this.config={...DEFAULT_CONFIG};
    this.inspect=inspect||(()=>this.inspectWindows());this.launch=launch||((c,log)=>this.launchWindows(c,log));
    this.archive=new HistoryArchive(path.join(dataDir,'history'));this.session=null;this.polling=null;
    this.telemetry=new Telemetry(clock,r=>this.record(r));this.state='stopped';this.message='Engine stopped';this.child=null;this.pid=null;this.log=null;this.runConfig=null;this.startedAt=null;this.inventory=null;this.inspection=null;this.exitCode=null;this.lastError=null;this.offset=0;this.decoder=null;this.partial='';this.reading=false;
  }
  record(r){
    if(!this.session||!this.runConfig)return;
    const c=this.runConfig;
    this.archive.enqueue({...r,session:this.session,interface:c.interfaceGuid,domain:c.domain,timestamping:'software',clockMode:c.adjustClock?'adjust':'monitor',clockPolicy:'ptp-only'});
  }
  recordEvent(event,detail){this.record({kind:'event',event,detail});}
  async init() {
    await fs.mkdir(path.join(this.dataDir,'logs'),{recursive:true});
    try { this.config=validateConfig(JSON.parse(await fs.readFile(this.configFile,'utf8'))); }
    catch(e) { if(e.code!=='ENOENT') throw Error('Invalid saved configuration; inspect config.json before starting'); }
  }
  async inspectWindows() {
    if(process.platform!=='win32') throw Error('Windows adapter inventory is available only on Windows');
    const {stdout}=await exec('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(this.webDir,'Inspect-Windows.ps1')],{windowsHide:true,timeout:20000,maxBuffer:1024*1024});
    return JSON.parse(stdout.replace(/^\uFEFF/,''));
  }
  async refresh() {
    if (!this.inspection) this.inspection=Promise.resolve().then(()=>this.inspect()).then(x=>{this.inventory=x;return x;}).finally(()=>{this.inspection=null;});
    return this.inspection;
  }
  async save(value) {
    if(this.state!=='stopped'||this.child) throw Error('Stop the managed engine before changing configuration');
    this.state='configuring';
    const temp=this.configFile+'.'+randomUUID()+'.tmp';
    try { const c=validateConfig(value); await fs.writeFile(temp,JSON.stringify(c,null,2)+'\n',{flag:'wx',mode:0o600});await fs.rename(temp,this.configFile);this.config=c;return c; }
    finally { this.state='stopped';await fs.unlink(temp).catch(()=>{}); }
  }
  launchWindows(c,log) {
    const args=['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(this.webDir,'Run-Engine.ps1'),'-Engine',this.engine,'-InterfaceGuid',c.interfaceGuid,'-Domain',String(c.domain),'-Log',log];
    if(c.adjustClock)args.push('-AdjustClock');if(c.legacyTimestamp)args.push('-LegacyTimestamp');if(c.allowSharedPorts)args.push('-AllowSharedPorts');
    return spawn('powershell.exe',args,{windowsHide:true,stdio:['pipe','pipe','pipe']});
  }
  async start(acknowledgements={}) {
    if(this.state!=='stopped'||this.child) throw Error('Engine already running or transitioning');
    this.state='starting';this.message='Checking Windows clock and PTP ports';this.lastError=null;this.exitCode=null;this.launchRefused=false;
    try {
      await fs.access(this.engine); const c=checkPreflight(this.config,await this.refresh(),acknowledgements);
      await this.polling;
      this.log=path.join(this.dataDir,'logs',`velvet-ptp-${new Date().toISOString().replace(/[:.]/g,'-')}-${randomUUID().slice(0,8)}.log`);
      this.offset=0;this.decoder=new StringDecoder('utf8');this.partial='';this.telemetry.reset();this.runConfig=c;this.startedAt=null;this.pid=null;
      this.session=randomUUID();this.recordEvent('launch_requested');
      const child=this.launch(c,this.log);this.child=child;
      parseLines(child.stdout,line=>this.onSupervisor(line));
      parseLines(child.stderr,line=>{this.lastError=line.slice(0,1000);this.telemetry.ingest('[supervisor] '+line);});
      child.stdin.on('error',()=>{this.message='Control pipe is unavailable; verify the native process';});
      // A failed OS spawn cannot have launched PowerShell or its native child.
      child.on('error',e=>{this.lastError=e.message;if(child.pid===undefined&&!this.pid)this.launchRefused=true;});
      child.on('close',code=>{void this.onClose(child,code);});
      return this.snapshot();
    } catch(e) {this.state=this.child?'uncertain':'stopped';this.message=this.child?'Supervisor launch uncertain; verify ptpd before restarting':'Start refused';this.lastError=e.message;throw e;}
  }
  onSupervisor(line) {
    let m;
    if((m=/^STARTED ([1-9]\d*)$/.exec(line))) {this.launchRefused=false;this.pid=Number(m[1]);this.startedAt=this.clock();this.state='running';this.message='Engine running';this.recordEvent('engine_started',{pid:this.pid});}
    else if(line==='NOT_STARTED'&&!this.pid) {this.launchRefused=true;this.message='Supervisor confirmed pre-launch failure';this.recordEvent('launch_refused');}
    else if(line==='STOP_SENT') {this.state='stopping';this.message='Ctrl+C delivered; waiting for engine exit';}
    else if(line==='STOP_TIMEOUT'||line.startsWith('STOP_ERROR ')) {this.state='running';this.message='Graceful stop not confirmed; engine was not forcibly terminated';this.lastError=line;this.recordEvent('stop_not_confirmed',line);}
    else if((m=/^EXIT (\d+)$/.exec(line))) {this.exitCode=Number(m[1]);this.message='Native engine exited';}
    else if(line) this.telemetry.ingest('[supervisor] '+line);
  }
  async onClose(child,code) {
    // Drain the final complete lines, including any backlog, before ending the session.
    for(let i=0;i<16;i++){const before=this.offset;await this.pollLog().catch(()=>{});if(this.offset-before<512*1024)break;}
    if(this.child!==child)return;
    // Missing STARTED is not evidence that CreateProcess failed: its acknowledgement
    // could have been lost. Only explicit native exit or confirmed pre-launch failure
    // permits clearing the management lock and starting again.
    const confirmed=this.exitCode!==null||(this.launchRefused===true&&this.pid===null);
    this.state=confirmed?'stopped':'uncertain';this.message=confirmed?'Engine stopped':'Supervisor exited without engine-exit confirmation; verify ptpd before restarting';this.endedAt=this.clock();
    this.exitCode=confirmed?(this.exitCode??code):null;this.child=null;this.pid=confirmed?null:this.pid;this.recordEvent(confirmed?'engine_stopped':'engine_uncertain',{exitCode:this.exitCode});
  }
  requestStop() {
    if(this.state!=='running'||!this.child||!this.pid)throw Error('No running managed engine is ready for graceful stop');
    this.state='stopping';this.message='Requesting graceful stop';this.recordEvent('stop_requested');
    this.child.stdin.write('stop\n',error=>{if(error){this.state='running';this.lastError=error.message;}});
    return this.snapshot();
  }
  pollLog(){
    if(!this.log)return Promise.resolve();
    if(!this.polling)this.polling=this.readLog().finally(()=>{this.polling=null;});
    return this.polling;
  }
  async readLog() {
    if (!this.log||this.reading) return;
    this.reading=true;let file;
    try {
      file=await fs.open(this.log,'r'); const st=await file.stat();
      let remain=Math.min(512*1024,Math.max(0,st.size-this.offset)); const buffer=Buffer.alloc(Math.min(65536,Math.max(1,remain)));
      while(remain>0) {const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,remain),this.offset);if(!bytesRead)break;this.offset+=bytesRead;remain-=bytesRead;this.partial+=this.decoder.write(buffer.subarray(0,bytesRead));let i;while((i=this.partial.indexOf('\n'))>=0){this.telemetry.ingest(this.partial.slice(0,i).replace(/\r$/,''));this.partial=this.partial.slice(i+1);}if(this.partial.length>32768)this.partial=this.partial.slice(-32768);}
    } catch(e) { if(e.code!=='ENOENT')this.lastError='Reading log: '+e.message; }
    finally { await file?.close().catch(()=>{});this.reading=false; }
  }
  snapshot() {
    return {version:'0.1.4-preview',historyArchive:this.archive.status(),config:this.config,runConfig:this.runConfig,state:this.state,message:this.message,pid:this.pid,exitCode:this.exitCode,lastError:this.lastError,log:this.log?path.basename(this.log):null,uptimeMs:this.startedAt===null?null:Math.round((this.state==='stopped'||this.state==='uncertain'?this.endedAt:this.clock())-this.startedAt),inventory:this.inventory,telemetry:this.telemetry.snapshot({running:this.state==='running'||this.state==='stopping',adjustClock:this.runConfig?.adjustClock===true})};
  }
}
