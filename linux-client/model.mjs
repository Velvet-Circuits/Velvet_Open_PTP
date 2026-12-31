// SPDX-License-Identifier: MIT
export const defaults = Object.freeze({ interface: '', domain: 10, timestamping: 'hardware', transport: 'UDPv4', delay: 'E2E', announce: 1, sync: 0, delayReq: 0 });
const options = (v, allowed, name) => { if (!allowed.includes(v)) throw Error('Invalid '+name); return v; };
const integer = (v, min, max, name) => { if (!Number.isInteger(v) || v < min || v > max) throw Error('Invalid '+name); return v; };
export function validateProfile(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw Error('Invalid profile');
  if (Object.keys(p).some(k => !(Object.hasOwn(defaults,k)))) throw Error('Unknown profile setting');
  if (typeof p.interface !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$/.test(p.interface) || p.interface === 'lo' || p.interface === 'global') throw Error('Select a valid Ethernet interface');
  return {
    interface: p.interface, domain: integer(p.domain,0,127,'domain'),
    timestamping: options(p.timestamping,['hardware','software'],'timestamping'),
    transport: options(p.transport,['UDPv4','UDPv6','L2'],'transport'),
    delay: options(p.delay,['E2E','P2P'],'delay mechanism'),
    announce: integer(p.announce,-3,4,'announce interval'),
    sync: integer(p.sync,-7,4,'sync interval'),
    delayReq: integer(p.delayReq,-7,4,'delay request interval')
  };
}
export function renderProfile(p) {
  p=validateProfile(p);
  return ['# Velvet Open PTP Linux Client - generated profile','[global]','clientOnly 1','domainNumber '+p.domain,'network_transport '+p.transport,'delay_mechanism '+p.delay,'time_stamping '+p.timestamping,'twoStepFlag 1','ptp_minor_version 0','logAnnounceInterval '+p.announce,'logSyncInterval '+p.sync,'logMinDelayReqInterval '+p.delayReq,'uds_address /run/velvet-ptp-client/ptp4l','uds_ro_address /run/velvet-ptp-client/ptp4lro','uds_ro_file_mode 0666','['+p.interface+']',''].join('\n');
}
export function parsePmc(text) {
  const datasets=Object.create(null); let current=null;
  for (const raw of text.split(/\r?\n/)) {
    const line=raw.trim();
    const response=line.match(/^(\S+).*\bRESPONSE\s+MANAGEMENT\s+([A-Z0-9_]+)\s*$/);
    if(response){current={identity:response[1],fields:Object.create(null)};(datasets[response[2]]??=[]).push(current);continue;}
    if(/sending:|MANAGEMENT_ERROR_STATUS|\bRESPONSE\s+MANAGEMENT/.test(line)){current=null;continue;}
    const pair=line.match(/^([A-Za-z][A-Za-z0-9_]*)\s+(.+)$/);
    if(current&&pair)current.fields[pair[1]]=pair[2].trim();
  }
  return datasets;
}
function numeric(value) { if(typeof value !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(value))return null;const n=Number(value);return Number.isFinite(n)?n:null; }
export function parseTimestampCaps(text) {
  const legacy=numeric(text.match(/^\s*PTP Hardware Clock:\s*(\d+)\s*$/m)?.[1]);
  const provider=numeric(text.match(/^\s*Hardware timestamp provider index:\s*(\d+)\s*$/m)?.[1]);
  const qualifier=text.match(/^\s*Hardware timestamp provider qualifier:\s*(\S+)/mi)?.[1]??null;
  const phc=legacy??(qualifier?.toLowerCase()==='precise'?provider:null);
  const flag=name=>new RegExp('^\\s*'+name+'(?:\\s*\\([^\\n]*\\))?\\s*$','m').test(text);
  return {hardwareTx:flag('hardware-transmit'),hardwareRx:flag('hardware-receive'),hardwareRaw:flag('hardware-raw-clock'),softwareTx:flag('software-transmit'),softwareRx:flag('software-receive'),phc,provider,qualifier};
}
export function summarize(datasets) {
  const ports=(datasets.PORT_DATA_SET??[]).map(x=>({identity:x.identity,state:x.fields.portState??null,pathDelayNs:numeric(x.fields.peerMeanPathDelay)}));
  const port=ports.find(x=>x.state==='SLAVE'||x.state==='CLIENT')??ports[0];
  const time=datasets.TIME_STATUS_NP?.[0]?.fields??{};
  const current=datasets.CURRENT_DATA_SET?.[0]?.fields??{};
  const parent=datasets.PARENT_DATA_SET?.[0]?.fields??{};
  const props=datasets.TIME_PROPERTIES_DATA_SET?.[0]?.fields??{};
  const local=datasets.DEFAULT_DATA_SET?.[0]?.fields??{};
  // No offset or delay from a non-client port, a lost GM, or an incomplete reply.
  const tracking=ports.length===1 && ['SLAVE','CLIENT'].includes(port?.state) && time.gmPresent==='true';
  const offsetNs=tracking?numeric(time.master_offset):null;
  const pathDelayNs=tracking?numeric(current.meanPathDelay):null;
  return { available:ports.length>0, portState:port?.state??null, domain:numeric(local.domainNumber), clockIdentity:local.clockIdentity??null, grandmaster:tracking?(time.gmIdentity??parent.grandmasterIdentity??null):null, grandmasterPresent:time.gmPresent==='true', offsetNs,pathDelayNs, stepsRemoved:tracking?numeric(current.stepsRemoved):null, utcOffset:numeric(props.currentUtcOffset), utcOffsetValid:props.currentUtcOffsetValid==='1', ptpTimescale:props.ptpTimescale==='1', leap61:props.leap61==='1',leap59:props.leap59==='1', tracking, ports };
}
export function parseSystemServo(text, now=Date.now()) {
  for(const line of text.split(/\r?\n/).reverse()){
    let record;try{record=JSON.parse(line);}catch{continue;}
    const m=String(record.MESSAGE??'').match(/\bCLOCK_REALTIME\b.*?\boffset\s+([+-]?\d+)\s+s(\d+)\s+freq\s+([+-]?\d+)/);
    const t=Number(record.__REALTIME_TIMESTAMP)/1000;
    if(m&&Number.isFinite(t)&&now-t>=-1000&&now-t<=10000)return { offsetNs:Number(m[1]),servoState:Number(m[2]),freqPpb:Number(m[3]),timestamp:new Date(t).toISOString() };
  }
  return null;
}
export function statusOf(ptp,systemServo,mode) {
  if(!ptp?.available)return 'unavailable';
  if(!ptp.tracking||ptp.offsetNs===null)return 'acquiring';
  if(Math.abs(ptp.offsetNs)>10000)return 'outside target';
  if(mode==='hardware'&&(!systemServo||!([2,3].includes(systemServo.servoState))))return 'PHC tracking — system unverified';
  if(mode==='hardware'&&Math.abs(ptp.offsetNs)+Math.abs(systemServo.offsetNs)>10000)return 'outside target';
  return 'within target (reported)';
}
