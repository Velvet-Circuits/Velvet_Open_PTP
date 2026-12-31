import { PTP_FIELDS } from './admin-model.mjs';

export const MANAGED_CONFIG='/etc/linuxptp/velvet-grandmaster.conf';
export const MANAGED_UNIT='velvet-ptp-grandmaster.service';
export const LEGACY_HEADER='# Velvet Open PTP managed Grandmaster configuration v1';
export const V2_HEADER='# Velvet Open PTP managed Grandmaster configuration v2';
export const MANAGED_HEADER='# Velvet Open PTP managed Grandmaster configuration v3';
export const TRANSPORTS=['UDPv4','UDPv6','L2'];
export const DELAYS=['E2E','P2P'];
export const PROFILE_FIELDS=['domain','interface','transport','delayMechanism','utcOffset'];
export const safeNic=name=>typeof name==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,14}$/.test(name)&&name!=='lo';
export function validateManaged(values){
  if(!values||typeof values!=='object'||Array.isArray(values))throw Error('Invalid managed configuration.');
  const keys=[...PROFILE_FIELDS,...Object.keys(PTP_FIELDS),'ignoreTransportSpecific','dscpEvent','dscpGeneral'];
  if(Object.keys(values).some(key=>!keys.includes(key)))throw Error('Unknown managed configuration parameter.');
  if(!Number.isInteger(values.domain)||values.domain<0||values.domain>255)throw Error('PTP domain must be 0–255.');
  if(!safeNic(values.interface))throw Error('Select a physical PTP-capable network interface.');
  if(!TRANSPORTS.includes(values.transport)||!DELAYS.includes(values.delayMechanism))throw Error('Unsupported transport or delay mechanism.');
  if(!Number.isInteger(values.utcOffset)||values.utcOffset<0||values.utcOffset>99)throw Error('Explicit TAI minus UTC offset must be an integer from 0 to 99 seconds.');
  for(const [key,[min,max]] of Object.entries(PTP_FIELDS))if(!Number.isInteger(values[key])||values[key]<min||values[key]>max)throw Error(`Invalid ${key}.`);
  const ignore=values.ignoreTransportSpecific??0;if(![0,1].includes(ignore))throw Error('Invalid ignore_transport_specific setting.');
  const dscpEvent=values.dscpEvent??0,dscpGeneral=values.dscpGeneral??0;
  for(const [key,value] of [['dscp_event',dscpEvent],['dscp_general',dscpGeneral]])if(!Number.isInteger(value)||value<0||value>63)throw Error(`Invalid ${key}: expected an integer from 0 to 63.`);
  return {...Object.fromEntries(keys.map(k=>[k,values[k]])),ignoreTransportSpecific:ignore,dscpEvent,dscpGeneral};
}
export function defaultManaged({domain,interface:iface,utcOffset,transport='UDPv4',delayMechanism='E2E'}){
  return validateManaged({domain,interface:iface,utcOffset,transport,delayMechanism,...Object.fromEntries(Object.entries(PTP_FIELDS).map(([k,[,,v]])=>[k,v]))});
}
// The owned profile is intentionally conservative: no claim of GPS/UTC traceability,
// hardware timestamping only, two-step, server-only, one physical interface.
export function renderManaged(values,format=3){
  const v=validateManaged(values);
  // Keep the earlier boolean fixture/API convention for v1 and v2.
  const version=format===true?1:format===false?2:format;
  if(![1,2,3].includes(version))throw Error('Unsupported managed profile version.');
  if(version===1&&v.ignoreTransportSpecific!==0)throw Error('Legacy profile cannot preserve transport-specific behavior.');
  if(version<3&&(v.dscpEvent!==0||v.dscpGeneral!==0))throw Error('Legacy profile cannot preserve DSCP markings.');
  return `${[LEGACY_HEADER,V2_HEADER,MANAGED_HEADER][version-1]}\n[global]\ndomainNumber ${v.domain}\npriority1 ${v.priority1}\npriority2 ${v.priority2}\nclockClass 248\nclockAccuracy 0xFE\noffsetScaledLogVariance 0xFFFF\nnetwork_transport ${v.transport}\ndelay_mechanism ${v.delayMechanism}\ntime_stamping hardware\ntwoStepFlag 1\nptp_minor_version 0\nlogAnnounceInterval ${v.logAnnounceInterval}\nlogSyncInterval ${v.logSyncInterval}\nlogMinDelayReqInterval ${v.logMinDelayReqInterval}\nutc_offset ${v.utcOffset}\n${version===1?'':`timeSource 0x50\nignore_transport_specific ${v.ignoreTransportSpecific}\n`}${version<3?'':`dscp_event ${v.dscpEvent}\ndscp_general ${v.dscpGeneral}\n`}uds_address /var/run/ptp4l\nuds_ro_address /var/run/ptp4lro\n\n[${v.interface}]\nserverOnly 1\n`;
}
export function parseManaged(text){
  const version=typeof text==='string'?[LEGACY_HEADER,V2_HEADER,MANAGED_HEADER].findIndex(header=>text.startsWith(header+'\n'))+1:0;
  if(!version)throw Error('Managed PTP profile is missing its ownership marker.');
  const rows=Object.create(null);let port=null,global=false;
  for(const line of text.split('\n').slice(1)){
    if(!line)continue;
    const header=line.match(/^\[([^\]]+)\]$/);
    if(header){global=header[1]==='global';if(!global)port=header[1];continue;}
    if(global){const pair=line.match(/^(\S+) (\S+)$/);if(!pair||Object.hasOwn(rows,pair[1]))throw Error('Managed profile contains unexpected syntax.');rows[pair[1]]=pair[2];}
  }
  const v=validateManaged({domain:Number(rows.domainNumber),interface:port,transport:rows.network_transport,delayMechanism:rows.delay_mechanism,utcOffset:Number(rows.utc_offset),ignoreTransportSpecific:version===1?0:Number(rows.ignore_transport_specific),dscpEvent:version<3?0:Number(rows.dscp_event),dscpGeneral:version<3?0:Number(rows.dscp_general),...Object.fromEntries(Object.keys(PTP_FIELDS).map(key=>[key,Number(rows[key])]))});
  if(renderManaged(v,version)!==text)throw Error('Managed profile was edited outside Velvet. Review it before changing it here.');
  return v;
}
export function editManaged(text,ptp={},profile={}){
  if(!ptp||typeof ptp!=='object'||Array.isArray(ptp)||!profile||typeof profile!=='object'||Array.isArray(profile))throw Error('Invalid profile edits.');
  if(Object.keys(ptp).some(k=>!Object.hasOwn(PTP_FIELDS,k))||Object.keys(profile).some(k=>!PROFILE_FIELDS.includes(k)))throw Error('Unsupported managed profile field.');
  const current=parseManaged(text),next=validateManaged({...current,...ptp,...profile});
  return Object.keys(next).every(k=>next[k]===current[k])?text:renderManaged(next);
}
export function phcArgs(v){return ['-s','CLOCK_REALTIME','-c',validateManaged(v).interface,'-O',String(v.utcOffset),'-m','-u','10'];}
export function ptpArgs(){return ['-f',MANAGED_CONFIG,'-m','-q'];}
