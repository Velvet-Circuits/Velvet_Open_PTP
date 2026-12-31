import { PTP_FIELDS } from './admin-model.mjs';

export const MANAGED_CONFIG='/etc/linuxptp/velvet-grandmaster.conf';
export const MANAGED_UNIT='velvet-ptp-grandmaster.service';
export const MANAGED_HEADER='# Velvet Open PTP managed Grandmaster configuration v1';
export const TRANSPORTS=['UDPv4','UDPv6','L2'];
export const DELAYS=['E2E','P2P'];
export const PROFILE_FIELDS=['domain','interface','transport','delayMechanism','utcOffset'];
export const safeNic=name=>typeof name==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,14}$/.test(name)&&name!=='lo';
export function validateManaged(values){
  if(!values||typeof values!=='object'||Array.isArray(values))throw Error('Invalid managed configuration.');
  const keys=[...PROFILE_FIELDS,...Object.keys(PTP_FIELDS)];
  if(Object.keys(values).some(key=>!keys.includes(key)))throw Error('Unknown managed configuration parameter.');
  if(!Number.isInteger(values.domain)||values.domain<0||values.domain>255)throw Error('PTP domain must be 0–255.');
  if(!safeNic(values.interface))throw Error('Select a physical PTP-capable network interface.');
  if(!TRANSPORTS.includes(values.transport)||!DELAYS.includes(values.delayMechanism))throw Error('Unsupported transport or delay mechanism.');
  if(!Number.isInteger(values.utcOffset)||values.utcOffset<0||values.utcOffset>99)throw Error('Explicit TAI minus UTC offset must be an integer from 0 to 99 seconds.');
  for(const [key,[min,max]] of Object.entries(PTP_FIELDS))if(!Number.isInteger(values[key])||values[key]<min||values[key]>max)throw Error(`Invalid ${key}.`);
  return Object.fromEntries(keys.map(k=>[k,values[k]]));
}
export function defaultManaged({domain,interface:iface,utcOffset,transport='UDPv4',delayMechanism='E2E'}){
  return validateManaged({domain,interface:iface,utcOffset,transport,delayMechanism,...Object.fromEntries(Object.entries(PTP_FIELDS).map(([k,[,,v]])=>[k,v]))});
}
// The owned profile is intentionally conservative: no claim of GPS/UTC traceability,
// hardware timestamping only, two-step, server-only, one physical interface.
export function renderManaged(values){
  const v=validateManaged(values);
  return `${MANAGED_HEADER}\n[global]\ndomainNumber ${v.domain}\npriority1 ${v.priority1}\npriority2 ${v.priority2}\nclockClass 248\nclockAccuracy 0xFE\noffsetScaledLogVariance 0xFFFF\nnetwork_transport ${v.transport}\ndelay_mechanism ${v.delayMechanism}\ntime_stamping hardware\ntwoStepFlag 1\nptp_minor_version 0\nlogAnnounceInterval ${v.logAnnounceInterval}\nlogSyncInterval ${v.logSyncInterval}\nlogMinDelayReqInterval ${v.logMinDelayReqInterval}\nutc_offset ${v.utcOffset}\nuds_address /var/run/ptp4l\nuds_ro_address /var/run/ptp4lro\n\n[${v.interface}]\nserverOnly 1\n`;
}
export function parseManaged(text){
  if(typeof text!=='string'||!text.startsWith(MANAGED_HEADER+'\n'))throw Error('Managed PTP profile is missing its ownership marker.');
  const rows=Object.create(null);let port=null,global=false;
  for(const line of text.split('\n').slice(1)){
    if(!line)continue;
    const header=line.match(/^\[([^\]]+)\]$/);
    if(header){global=header[1]==='global';if(!global)port=header[1];continue;}
    if(global){const pair=line.match(/^(\S+) (\S+)$/);if(!pair||Object.hasOwn(rows,pair[1]))throw Error('Managed profile contains unexpected syntax.');rows[pair[1]]=pair[2];}
  }
  const v=validateManaged({domain:Number(rows.domainNumber),interface:port,transport:rows.network_transport,delayMechanism:rows.delay_mechanism,utcOffset:Number(rows.utc_offset),...Object.fromEntries(Object.keys(PTP_FIELDS).map(key=>[key,Number(rows[key])]))});
  if(renderManaged(v)!==text)throw Error('Managed profile was edited outside Velvet. Review it before changing it here.');
  return v;
}
export function editManaged(text,ptp={},profile={}){
  if(!ptp||typeof ptp!=='object'||Array.isArray(ptp)||!profile||typeof profile!=='object'||Array.isArray(profile))throw Error('Invalid profile edits.');
  if(Object.keys(ptp).some(k=>!Object.hasOwn(PTP_FIELDS,k))||Object.keys(profile).some(k=>!PROFILE_FIELDS.includes(k)))throw Error('Unsupported managed profile field.');
  return renderManaged({...parseManaged(text),...ptp,...profile});
}
export function phcArgs(v){return ['-s','CLOCK_REALTIME','-c',validateManaged(v).interface,'-O',String(v.utcOffset),'-m','-u','10'];}
export function ptpArgs(){return ['-f',MANAGED_CONFIG,'-m','-q'];}
