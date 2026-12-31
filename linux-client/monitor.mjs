// SPDX-License-Identifier: MIT
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm,readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {parsePmc,summarize,parseTimestampCaps,parseSystemServo,statusOf} from './model.mjs';
const exec=promisify(execFile);
async function run(command,args){try{const {stdout}=await exec(command,args,{timeout:3500,maxBuffer:262144,env:{...process.env,LC_ALL:'C'}});return {ok:true,stdout};}catch(e){return {ok:false,stdout:e.stdout??'',error:String(e.stderr||e.message).slice(0,350)};}}
export async function discoverInterfaces(){
  const names=await readdir('/sys/class/net');
  return Promise.all(names.filter(n=>n!=='lo').map(async name=>{
    const cap=await run('ethtool',['-T',name]);const state=await readFile(join('/sys/class/net',name,'operstate'),'utf8').catch(()=> 'unknown');
    return {name,state:state.trim(),capabilities:cap.ok?parseTimestampCaps(cap.stdout):null};
  }));
}
const commands=['GET PORT_DATA_SET','GET TIME_STATUS_NP','GET CURRENT_DATA_SET','GET PARENT_DATA_SET','GET DEFAULT_DATA_SET','GET TIME_PROPERTIES_DATA_SET'];
export async function collect({domain=10,socket='/run/velvet-ptp-client/ptp4lro',mode='hardware',servoUnit='velvet-ptp-client-phc.service'}={}) {
  const timestamp=new Date().toISOString();
  const dir=await mkdtemp(join(tmpdir(),'velvet-pmc-'));
  let response;
  try {response=await run('pmc',['-u','-d',String(domain),'-s',socket,'-i',join(dir,'pmc'), ...commands]);}
  finally {await rm(dir,{recursive:true,force:true});}
  const ptp=summarize(parsePmc(response.stdout));
  // Discard partial management data if the PMC command failed.
  if(!response.ok){ptp.available=false;ptp.tracking=false;ptp.offsetNs=null;ptp.pathDelayNs=null;ptp.grandmaster=null;}
  const [journal,clocks]=await Promise.all([
    mode==='hardware'?run('journalctl',['--no-pager','-o','json','-n','40','-u',servoUnit]):Promise.resolve({ok:false,stdout:''}),
    run('systemctl',['show','--property=Id,ActiveState','chrony.service','chronyd.service','systemd-timesyncd.service','ntp.service','ntpsec.service','velvet-ptp-client.service',servoUnit])
  ]);
  const systemServo=mode==='hardware'&&journal.ok?parseSystemServo(journal.stdout):null;
  const services=clocks.stdout.trim().split(/\n\s*\n/).filter(Boolean).map(block=>Object.fromEntries(block.split('\n').map(l=>l.split(/=(.*)/s).slice(0,2))));
  return {timestamp,mode,ptp,systemServo,services,status:statusOf(ptp,systemServo,mode),errors:[!response.ok?response.error:!ptp.available?'No PTP management reply. Check socket, domain and engine.':null,mode==='hardware'&&!systemServo?'No recent CLOCK_REALTIME servo sample (journal access, service or freshness).':null,!clocks.ok?'Service state query unavailable.':null].filter(Boolean)};
}
