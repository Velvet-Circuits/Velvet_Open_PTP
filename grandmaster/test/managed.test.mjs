import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {defaultManaged,renderManaged,parseManaged,editManaged,phcArgs,ptpArgs,MANAGED_CONFIG,MANAGED_UNIT} from '../managed-model.mjs';
import {superviseManaged,phcStartupReady,managedMasterReady,managedMasterProblem,managedVerificationArgs,grandmasterSettingsCommand,chronyMonitorArgs,createChronyMonitor} from '../managed-engine.mjs';
import {inspectAdopted,buildMigrationProfile,switchDashboardEnv,verifyManagedLive} from '../migration-model.mjs';
import {createAdminManager} from '../admin-manager.mjs';
import {parsePhcSamples} from '../monitor.mjs';
const config=defaultManaged({domain:10,interface:'eth0',utcOffset:37});
const text=renderManaged(config);
function management(v){return `aabbcc.fffe.ddeeff-0 seq 0 RESPONSE MANAGEMENT DEFAULT_DATA_SET\n domainNumber ${v.domain}\n priority1 ${v.priority1}\n priority2 ${v.priority2}\n clockClass 248\n clockAccuracy 0xfe\n offsetScaledLogVariance 0xffff\naabbcc.fffe.ddeeff-1 seq 1 RESPONSE MANAGEMENT PORT_DATA_SET\n portState MASTER\n delayMechanism ${v.delayMechanism==='E2E'?1:2}\n logSyncInterval ${v.logSyncInterval}\n logAnnounceInterval ${v.logAnnounceInterval}\n logMinDelayReqInterval ${v.logMinDelayReqInterval}\naabbcc.fffe.ddeeff-1 seq 2 RESPONSE MANAGEMENT PORT_PROPERTIES_NP\n portIdentity aabbcc.fffe.ddeeff-1\n interface ${v.interface}\naabbcc.fffe.ddeeff-0 seq 3 RESPONSE MANAGEMENT TIME_PROPERTIES_DATA_SET\n currentUtcOffset ${v.utcOffset}\n currentUtcOffsetValid 1\n ptpTimescale 1\n leap61 0\n leap59 0\n timeTraceable 0\n frequencyTraceable 0\n timeSource 0x50\n`;}
test('managed profile owns only a conservative single-interface hardware Grandmaster and round-trips exactly',()=>{
  assert.deepEqual(parseManaged(text),config);assert.match(text,/clockClass 248\nclockAccuracy 0xFE/);assert.match(text,/time_stamping hardware/);assert.match(text,/\[eth0\]\nserverOnly 1/);
  const updated=parseManaged(editManaged(text,{priority1:99},{domain:11,interface:'eth1',transport:'L2',delayMechanism:'P2P',utcOffset:37}));assert.equal(updated.domain,11);assert.equal(updated.interface,'eth1');assert.equal(updated.priority1,99);assert.equal(updated.transport,'L2');
  assert.deepEqual(phcArgs(updated).slice(0,6),['-s','CLOCK_REALTIME','-c','eth1','-O','37']);assert.deepEqual(ptpArgs().slice(0,2),['-f',MANAGED_CONFIG]);
  for(const profile of [{domain:256},{interface:'eth0\nserverOnly 0'},{interface:'lo'},{transport:'arbitrary'},{utcOffset:37.5},{extra:'unsafe'}])assert.throws(()=>editManaged(text,{},profile));assert.throws(()=>editManaged(text,{clockClass:6},{}));assert.throws(()=>parseManaged(text.replace('clockClass 248','clockClass 6')));assert.throws(()=>parseManaged(text+'# external edit\n'));
});
test('fresh provisioning generates a complete profile and preferred NTP source in a staging directory only',async()=>{
  const stage=await mkdtemp(join(tmpdir(),'velvet-profile-test-'));
  const profile=join(stage,'velvet-grandmaster.conf'),source=join(stage,'velvet-open-ptp.sources');
  try{
    execFileSync(process.execPath,[fileURLToPath(new URL('../deploy/generate-profile.mjs',import.meta.url)),stage,'eth0','10','37','192.0.2.1','UDPv4','E2E']);
    assert.deepEqual(parseManaged(await readFile(profile,'utf8')),config);assert.match(await readFile(source,'utf8'),/^server 192\.0\.2\.1 iburst prefer$/m);
  }finally{await rm(profile,{force:true});await rm(source,{force:true});await rmdir(stage);}
});
test('live managed readiness validates domain, interface, role, time scale, offset and delay mechanism',()=>{
  const actual=management(config);assert.equal(managedMasterReady(actual,config),true);
  for(const wrong of [actual.replace('domainNumber 10','domainNumber 11'),actual.replace('interface eth0','interface eth1'),actual.replace('portState MASTER','portState LISTENING'),actual.replace('currentUtcOffset 37','currentUtcOffset 0'),actual.replace('ptpTimescale 1','ptpTimescale 0'),actual.replace('delayMechanism 1','delayMechanism 2')])assert.equal(managedMasterReady(wrong,config),false);
  const sample=parsePhcSamples(`${new Date().toISOString()} host node[1]: phc2sys[2]: phc2sys[123.10]: eth0 rms 150 max 500 freq -21000 +/- 10 delay 324 +/- 3`)[0];assert.equal(phcStartupReady(sample,'eth0'),true);assert.equal(phcStartupReady(sample,'eth1'),false);assert.equal(phcStartupReady({...sample,rmsNs:20000},'eth0'),false);
});
test('LinuxPTP read-only UDS rejects the port properties GET; root verification uses only fixed GETs on UDS-RW',async()=>{
  const live=management(config);
  const denied=live.replace(/aabbcc\.fffe\.ddeeff-1 seq 2 RESPONSE MANAGEMENT PORT_PROPERTIES_NP\n[\s\S]*?(?=aabbcc\.fffe\.ddeeff-0 seq 3)/,'aabbcc.fffe.ddeeff-0 seq 2 RESPONSE MANAGEMENT_ERROR_STATUS \n');
  assert.equal(managedMasterReady(denied,config),false);
  assert.match(managedMasterProblem(denied,config),/No PORT_PROPERTIES_NP response/);
  assert.equal(managedMasterReady(live,config),true);
  assert.match(managedMasterProblem(live.replace('interface eth0','interface eth1'),config),/interface differs/);
  assert.deepEqual(managedVerificationArgs(config),['-u','-b','0','-d','10','-s','/var/run/ptp4l','GET DEFAULT_DATA_SET','GET PORT_DATA_SET','GET PORT_PROPERTIES_NP','GET TIME_PROPERTIES_DATA_SET']);
  const script=await readFile(new URL('../deploy/migrate-adopted-grandmaster.sh',import.meta.url),'utf8');
  assert.match(script,/query\(\)\{ \/usr\/sbin\/pmc -u -b 0 -d "\$domain" -s \/var\/run\/ptp4l 'GET DEFAULT_DATA_SET' 'GET PORT_DATA_SET' 'GET PORT_PROPERTIES_NP' 'GET TIME_PROPERTIES_DATA_SET'/);
});
test('Chrony 4.8+ monitoring stays within the restricted root service and uses only fixed localhost queries',async()=>{
  const version='chronyc (chrony) version 4.8 (+READLINE +SECHASH +IPV6)';
  assert.deepEqual(chronyMonitorArgs(version,'tracking'),['-u','root','-h','127.0.0.1','-n','tracking']);
  assert.deepEqual(chronyMonitorArgs('chronyc (chrony) version 4.5','tracking'),['-h','127.0.0.1','-n','tracking']);
  assert.throws(()=>chronyMonitorArgs(version,'makestep'),/Unsupported Chrony monitoring action/);
  const calls=[];const m=createChronyMonitor(async(file,args)=>{calls.push([file,args]);return {ok:true,stdout:args[0]==='-v'?version:args.includes('tracking')?'Leap status : Normal\n':'try: 1, refid: C0000201, correction: 0.000010000\n'};});
  assert.deepEqual(await m.readiness(),{problem:null,leap:'Normal'});
  assert.deepEqual(calls.map(c=>c[1]),[['-v'],['-u','root','-h','127.0.0.1','-n','waitsync','30','0.001','0','2'],['-u','root','-h','127.0.0.1','-n','tracking']]);
  await m.query('tracking');assert.equal(calls.filter(c=>c[1][0]==='-v').length,1);
  const blocked=createChronyMonitor(async(_f,args)=>args[0]==='-v'?{ok:true,stdout:version}:{ok:false,stderr:'setgroups() failed : Operation not permitted'});
  assert.match((await blocked.readiness()).problem,/setgroups\(\) failed/);
  const leap=createChronyMonitor(async(_f,args)=>({ok:true,stdout:args[0]==='-v'?version:args.includes('tracking')?'Leap status : Insert second\n':''}));
  assert.equal((await leap.readiness()).leap,'Insert second');assert.match((await leap.readiness()).problem,/Insert second/);
});
test('migration includes an explicit verified retry path and runs the Chrony runtime check before interruption',async()=>{
  const script=await readFile(new URL('../deploy/migrate-adopted-grandmaster.sh',import.meta.url),'utf8');
  assert.match(script,/\[\[ "\$\(cat "\$state\/phase"\)" == rolled-back \]\]/);
  assert.match(script,/cmp -s "\$newconfig" "\$state\/managed.conf"/);
  assert.match(script,/cmp -s "\$units\/\$new" "\$root\/deploy\/\$new"/);
  assert.match(script,/--check-chrony \|\| fail/);
  assert.ok(script.indexOf('\ncheck_chrony_runtime\nphase switching')!==-1);
});
const adopted='[global]\ndomainNumber 10\npriority1 128\npriority2 128\nclockClass 248\nclockAccuracy 0xFE\nnetwork_transport UDPv4\ndelay_mechanism E2E\ntime_stamping hardware\ntwoStepFlag 1\nptp_minor_version 0\nlogAnnounceInterval 1\nlogSyncInterval 0\nlogMinDelayReqInterval 0\nignore_transport_specific 1\n[eth0]\nserverOnly 1\n';
test('migration imports the strict NTP-backed adopted profile and preserves transport-specific behavior',()=>{
  assert.equal(inspectAdopted(adopted).iface,'eth0');const generated=buildMigrationProfile(adopted,management(config));const p=parseManaged(generated);
  assert.equal(p.ignoreTransportSpecific,1);assert.equal(p.utcOffset,37);assert.equal(p.domain,10);assert.match(generated,/timeSource 0x50\nignore_transport_specific 1/);
  assert.ok(verifyManagedLive(generated,management(p)));assert.match(grandmasterSettingsCommand(p),/currentUtcOffset 37 leap61 0 leap59 0 currentUtcOffsetValid 1 ptpTimescale 1 timeTraceable 0 frequencyTraceable 0 timeSource 0x50$/);
  assert.throws(()=>buildMigrationProfile(adopted,management(config).replace('currentUtcOffsetValid 1','currentUtcOffsetValid 0')));assert.throws(()=>buildMigrationProfile(adopted,management(config).replace('timeSource 0x50','timeSource 0xa0')));assert.throws(()=>buildMigrationProfile(adopted.replace('priority1 128','priority1 128\npriority1 127'),management(config)));assert.throws(()=>buildMigrationProfile(adopted.replace('priority1 128','priority1 128\nunknown_option 1'),management(config)));assert.throws(()=>buildMigrationProfile(adopted+'[eth1]\nserverOnly 1\n',management(config)));
});
test('migration switches only two dashboard settings and rejects conflicting overrides',()=>{
  const env='VELVET_LISTEN_HOST=127.0.0.1\nVELVET_PTP_CONFIG=/etc/linuxptp/grandmaster.conf\nVELVET_PTP_SERVICE=ptp-grandmaster.service\n# VELVET_PTP_DOMAIN=10\n';
  const switched=switchDashboardEnv(env);assert.match(switched,/VELVET_PTP_CONFIG=\/etc\/linuxptp\/velvet-grandmaster.conf/);assert.match(switched,/VELVET_PTP_SERVICE=velvet-ptp-grandmaster.service/);assert.match(switched,/VELVET_LISTEN_HOST=127.0.0.1/);assert.match(switched,/# VELVET_PTP_DOMAIN=10/);assert.throws(()=>switchDashboardEnv(env+'VELVET_PTP_DOMAIN=10\n'));assert.throws(()=>switchDashboardEnv(env.replace('ptp-grandmaster.service','other.service')));
});
test('v0.3.0 and v0.3.1 managed profiles remain readable; no-op edits do not rewrite them',()=>{for(const version of [1,2]){const legacy=renderManaged(config,version);assert.deepEqual(parseManaged(legacy),config);assert.equal(editManaged(legacy,{},{}),legacy);assert.match(editManaged(legacy,{priority1:99},{}),/configuration v3/);}});
test('adopted migration preserves both DSCP markings including subsequent UI edits',()=>{
  const withQos=adopted.replace('ignore_transport_specific 1','ignore_transport_specific 1\ndscp_event 46\ndscp_general 34');
  const migrated=buildMigrationProfile(withQos,management(config));
  assert.match(migrated,/dscp_event 46\ndscp_general 34/);
  const p=parseManaged(editManaged(migrated,{priority1:99},{}));assert.equal(p.dscpEvent,46);assert.equal(p.dscpGeneral,34);assert.equal(p.priority1,99);
  assert.throws(()=>buildMigrationProfile(withQos.replace('dscp_event 46','dscp_event 64'),management(config)),/Invalid dscp_event/);
  assert.throws(()=>buildMigrationProfile(withQos.replace('dscp_general 34','dscp_general -1'),management(config)),/Invalid dscp_general/);
  assert.throws(()=>renderManaged(p,2),/cannot preserve DSCP/);
  assert.throws(()=>editManaged(migrated,{},{dscpEvent:46}),/Unsupported managed profile field/);
});
test('migration reports all unsupported option names instead of stopping at the first one',()=>{
  assert.throws(()=>inspectAdopted(adopted.replace('ignore_transport_specific 1','ignore_transport_specific 1\nunknown1 5\nunknown2 6').replace('serverOnly 1','serverOnly 1\nunknown3 7')),/global: unknown1, global: unknown2, port: unknown3/);
});
function lifecycle(){
  const events=[];let phcExit,ptpExit,ready;
  const notified=new Promise(resolve=>{ready=resolve;});
  const phc={name:'phc2sys',finished:new Promise(resolve=>{phcExit=resolve;}),stop:async()=>{events.push('stop-phc');}};
  const ptp={name:'ptp4l',finished:new Promise(resolve=>{ptpExit=resolve;}),stop:async()=>{events.push('stop-ptp');}};
  const deps={preflight:async()=>{events.push('check-ntp');},startPhc:()=>{events.push('start-phc');return phc;},waitPhc:async()=>{events.push('verify-phc');},startPtp:()=>{events.push('start-ptp');return ptp;},waitMaster:async()=>{events.push('verify-master');},notifyReady:async()=>{events.push('notify');ready();},health:()=>new Promise(()=>{})};
  return{events,deps,notified,phcExit,ptpExit};
}
test('managed supervisor gates PTP startup on PHC readiness, then shuts down PTP when PHC dies',async()=>{
  const f=lifecycle();const running=superviseManaged(config,f.deps);const result=assert.rejects(running,/phc2sys exited/);await f.notified;assert.deepEqual(f.events,['check-ntp','start-phc','verify-phc','start-ptp','verify-master','notify']);f.phcExit('1');await result;assert.deepEqual(f.events.slice(-2),['stop-ptp','stop-phc']);
});
test('failed NTP/PHC preflight does not start PTP; graceful stop closes both children',async()=>{
  const a=lifecycle();a.deps.waitPhc=async()=>{throw Error('PHC not ready');};await assert.rejects(superviseManaged(config,a.deps),/PHC not ready/);assert.deepEqual(a.events,['check-ntp','start-phc','stop-phc']);
  const b=lifecycle();b.deps.preflight=async()=>{throw Error('NTP unavailable');};await assert.rejects(superviseManaged(config,b.deps),/NTP unavailable/);assert.equal(b.events.length,0);
  const c=lifecycle(),controller=new AbortController();const running=superviseManaged(config,c.deps,controller.signal);await c.notified;controller.abort();await running;assert.deepEqual(c.events.slice(-2),['stop-ptp','stop-phc']);
});
function fixture(active=true){
  const files=new Map([[MANAGED_CONFIG,{text,mode:0o644}],['/etc/chrony/chrony.conf',{text:'sourcedir /etc/chrony/sources.d\n',mode:0o644}]]),writes=[],commands=[];
  const nics=['eth0','eth1'].map((name,i)=>({name,link:'up',available:true,hardwareTimestamping:true,phcDevice:`/dev/ptp${i}`}));let failRestart=false;
  const manager=createAdminManager({settings:{configPath:MANAGED_CONFIG,service:MANAGED_UNIT},read:async(p,optional)=>files.get(p)??(optional?{text:null,mode:0o644}:Promise.reject(Error('missing'))),replace:async(p,t,mode)=>{writes.push([p,t]);if(t===null)files.delete(p);else files.set(p,{text:t,mode});},checkDir:async()=>{},delay:async()=>{},scan:async()=>nics,command:async(file,args)=>{commands.push([file,args]);if(args[0]==='is-active')return {ok:active,stdout:''};if(args[0]==='show')return {ok:true,stdout:'inactive\n'};if(args[0]==='restart'&&failRestart){failRestart=false;return{ok:false,stdout:''};}return{ok:true,stdout:file.endsWith('/pmc')?management(parseManaged(files.get(MANAGED_CONFIG).text)):''};}});
  return{manager,files,writes,commands,nics,fail:()=>{failRestart=true;}};
}
test('managed profile edits validate the NIC, use the new domain and roll back the whole profile',async()=>{
  const f=fixture(),old=await f.manager.status();assert.equal(old.engineMode,'managed');assert.equal(old.profile.domain,10);assert.equal(old.interfaces.length,2);
  await assert.rejects(f.manager.preview({revision:old.revision,profile:{interface:'eth2'}}),/not up/);assert.equal(f.writes.length,0);
  const body={revision:old.revision,profile:{domain:23,interface:'eth1',transport:'L2',delayMechanism:'P2P'}};
  const p=await f.manager.preview(body);assert.ok(p.ptpRestart);assert.equal(p.changes.find(c=>c.field==='domain').after,23);assert.equal(f.writes.length,0);
  await f.manager.apply({...body,confirm:true});const next=await f.manager.status();assert.equal(next.profile.interface,'eth1');assert.equal(next.profile.domain,23);assert.deepEqual(f.commands.find(([file])=>file.endsWith('/pmc'))[1],managedVerificationArgs(parseManaged(f.files.get(MANAGED_CONFIG).text)));assert.equal(next.rollbackAvailable,true);
  await f.manager.rollback({confirm:true,revision:next.revision});assert.equal(f.files.get(MANAGED_CONFIG).text,text);
});
test('stopped managed clock can stage configuration without starting or restarting PTP',async()=>{
  const f=fixture(false),s=await f.manager.status(),body={revision:s.revision,profile:{domain:45}};const p=await f.manager.preview(body);assert.equal(p.ptpChanged,true);assert.equal(p.ptpRestart,false);const result=await f.manager.apply({...body,confirm:true});assert.match(result.message,/remains stopped/);assert.equal(parseManaged(f.files.get(MANAGED_CONFIG).text).domain,45);assert.ok(!f.commands.some(([,args])=>['start','restart'].includes(args[0])));
});
test('failed managed restart restores the complete original profile',async()=>{const f=fixture(),s=await f.manager.status();f.fail();await assert.rejects(f.manager.apply({revision:s.revision,profile:{domain:22,interface:'eth1'},confirm:true}),/Previous configuration restored/);assert.equal(f.files.get(MANAGED_CONFIG).text,text);assert.equal(f.commands.filter(([,a])=>a[0]==='restart').length,2);});
