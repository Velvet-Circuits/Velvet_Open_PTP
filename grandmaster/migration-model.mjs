import {defaultManaged,validateManaged,renderManaged,safeNic,parseManaged} from './managed-model.mjs';
import {PTP_FIELDS} from './admin-model.mjs';
import {parsePmc} from './monitor.mjs';
import {managedMasterReady,managedMasterProblem} from './managed-engine.mjs';

const fixed={clockClass:248,clockAccuracy:0xfe,offsetScaledLogVariance:0xffff,time_stamping:'hardware',twoStepFlag:1,ptp_minor_version:0,transportSpecific:0,timeSource:0x50};
const allowed=new Set(['domainNumber','network_transport','delay_mechanism','utc_offset','ignore_transport_specific','dscp_event','dscp_general','uds_address','uds_ro_address',...Object.keys(PTP_FIELDS),...Object.keys(fixed)]);
export function inspectAdopted(text){
  const global=Object.create(null),port=Object.create(null),unsupported=new Set();let section=null,iface=null,globals=0;
  for(const raw of text.split(/\r?\n/)){
    const line=raw.split('#')[0].trim();if(!line)continue;
    const header=line.match(/^\[([^\]]+)\]$/);if(header){if(header[1]==='global'){if(++globals!==1||iface)throw Error('Expected one global section before one interface.');section=global;}else{if(iface||!safeNic(header[1])||globals!==1)throw Error('Migration supports one physical PTP interface only.');iface=header[1];section=port;}continue;}
    const m=line.match(/^(\S+)\s+(\S+)$/);if(!section||!m||Object.hasOwn(section,m[1]))throw Error(`Unsupported or duplicate configuration entry: ${line.split(/\s/)[0]}`);
    if(section===global&&!allowed.has(m[1]))unsupported.add(`global: ${m[1]}`);
    if(section===port&&m[1]!=='serverOnly')unsupported.add(`port: ${m[1]}`);
    section[m[1]]=m[2];
  }
  if(unsupported.size)throw Error(`Unsupported PTP options: ${[...unsupported].join(', ')}`);
  if(globals!==1||!iface||port.serverOnly!=='1')throw Error('Expected one explicitly server-only PTP interface.');
  for(const [key,value] of Object.entries(fixed))if(global[key]!==undefined&&(typeof value==='number'?Number(global[key])!==value:global[key]!==value))throw Error(`Cannot preserve unsupported ${key}.`);
  for(const [key,socket] of [['uds_address','ptp4l'],['uds_ro_address','ptp4lro']])if(global[key]&&!['/run/'+socket,'/var/run/'+socket].includes(global[key]))throw Error(`Unsupported ${key}.`);
  if(!global.domainNumber||!/^\d+$/.test(global.domainNumber))throw Error('Explicit PTP domain required.');
  const domain=Number(global.domainNumber);if(domain>255)throw Error('Unsupported PTP domain.');
  return {global,iface,domain};
}
export function buildMigrationProfile(configText,liveText){
  const {global,iface,domain}=inspectAdopted(configText),data=parsePmc(liveText),time=data.TIME_PROPERTIES_DATA_SET?.[0]?.fields;
  if(!time||!/^\d+$/.test(time.currentUtcOffset||''))throw Error('Live TAI–UTC offset must be explicitly available.');
  const offset=Number(time.currentUtcOffset);
  if(global.utc_offset!==undefined&&Number(global.utc_offset)!==offset)throw Error('Configured UTC offset differs from live UTC offset.');
  const base=defaultManaged({domain,interface:iface,utcOffset:offset,transport:global.network_transport??'UDPv4',delayMechanism:global.delay_mechanism??'E2E'});
  const values=validateManaged({...base,...Object.fromEntries(Object.keys(PTP_FIELDS).filter(k=>global[k]!==undefined).map(k=>[k,Number(global[k])])),ignoreTransportSpecific:global.ignore_transport_specific===undefined?0:Number(global.ignore_transport_specific),dscpEvent:global.dscp_event===undefined?0:Number(global.dscp_event),dscpGeneral:global.dscp_general===undefined?0:Number(global.dscp_general)});
  const problem=managedMasterProblem(liveText,values);
  if(problem)throw Error(`Live PTP identity/time properties do not match the supported NTP-backed Grandmaster profile: ${problem} No migration attempted.`);
  return renderManaged(values);
}
export function switchDashboardEnv(text){
  const expected={VELVET_PTP_CONFIG:'/etc/linuxptp/grandmaster.conf',VELVET_PTP_SERVICE:'ptp-grandmaster.service'};
  const replacement={VELVET_PTP_CONFIG:'/etc/linuxptp/velvet-grandmaster.conf',VELVET_PTP_SERVICE:'velvet-ptp-grandmaster.service'};
  const seen=new Set();const lines=text.split(/\r?\n/).map(line=>{
    if(/^\s*VELVET_PTP_(DOMAIN|INTERFACE|RO_SOCKET)\s*=/.test(line))throw Error('Remove active dashboard overrides before migration.');
    const m=line.match(/^\s*(VELVET_PTP_CONFIG|VELVET_PTP_SERVICE)\s*=(.*)$/);if(!m)return line;
    if(seen.has(m[1])||m[2].trim()!==expected[m[1]])throw Error('Unexpected dashboard clock settings.');seen.add(m[1]);return `${m[1]}=${replacement[m[1]]}`;
  });
  if(seen.size!==2)throw Error('Missing adopted dashboard settings.');return lines.join(text.includes('\r\n')?'\r\n':'\n');
}
export function verifyManagedLive(profile,stdout){return managedMasterReady(stdout,parseManaged(profile));}
