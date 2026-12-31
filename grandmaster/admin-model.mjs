import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

// Deliberately limited for an adopted Grandmaster: domain, NIC, transport and
// clock quality can affect external phc2sys/init scripts and are not edited.
export const PTP_FIELDS = Object.freeze({ priority1: [0,255,128], priority2: [0,255,128], logAnnounceInterval: [-3,4,1], logSyncInterval: [-4,3,0], logMinDelayReqInterval: [-4,4,0] });
const keys = Object.keys(PTP_FIELDS);
export const revision = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export function validToken(expected, supplied) {
  if (!/^[a-f0-9]{64}$/.test(expected || '') || !/^[a-f0-9]{64}$/.test(supplied || '')) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));
}
export function inspectPtp(text) {
  let section = '', globalCount = 0;
  const explicit = Object.create(null), overrides = new Set(), duplicates = new Set();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#')[0].trim();
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) { section = header[1]; if (section === 'global') globalCount++; continue; }
    const pair = line.match(/^(\S+)\s+(.+)$/);
    if (!pair || !keys.includes(pair[1])) continue;
    if (section === 'global') { if (Object.hasOwn(explicit,pair[1])) duplicates.add(pair[1]); explicit[pair[1]] = pair[2].trim(); }
    else overrides.add(pair[1]);
  }
  const values = {}, editable = {};
  for (const key of keys) {
    const [min,max,fallback] = PTP_FIELDS[key]; const original = explicit[key];
    const val = original === undefined ? fallback : /^-?\d+$/.test(original) ? Number(original) : null;
    values[key] = val; editable[key] = globalCount === 1 && !overrides.has(key) && !duplicates.has(key) && Number.isInteger(val) && val >= min && val <= max;
  }
  return { values, editable, globalCount };
}
export function updatePtp(text, edits) {
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) throw Error('Invalid PTP edits.');
  const current = inspectPtp(text);
  const changes = {};
  for (const [k,v] of Object.entries(edits)) {
    if (!Object.hasOwn(PTP_FIELDS,k) || !current.editable[k]) throw Error(`PTP field is not editable: ${k}`);
    const [min,max] = PTP_FIELDS[k]; if (!Number.isInteger(v) || v < min || v > max) throw Error(`Invalid value for ${k}.`);
    if (v !== current.values[k]) changes[k] = v;
  }
  if (!Object.keys(changes).length) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n'; const lines = text.split(/\r?\n/);
  let global = false, start = -1; const seen = new Set();
  for (let i=0;i<lines.length;i++) {
    const clean = lines[i].split('#')[0].trim(); const section = clean.match(/^\[([^\]]+)\]$/);
    if (section) { global = section[1] === 'global'; if (global) start=i; continue; }
    if (!global) continue;
    const pair = lines[i].match(/^(\s*)(\S+)\s+[^#]*?(\s*#.*)?$/);
    if (pair && Object.hasOwn(changes,pair[2])) { lines[i]=`${pair[1]}${pair[2]} ${changes[pair[2]]}${pair[3] || ''}`; seen.add(pair[2]); }
  }
  lines.splice(start+1,0,...Object.entries(changes).filter(([k])=>!seen.has(k)).map(([k,v])=>`${k} ${v}`));
  return lines.join(eol);
}
export function validHost(value) {
  return typeof value === 'string' && value.length <= 253 && (isIP(value)>0 || /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(value));
}
export const NTP_HEADER = '# Managed by Velvet Open PTP. Other Chrony sources are untouched.\n';
export function makeNtpSources(rows) {
  if (!Array.isArray(rows) || rows.length > 8) throw Error('Supply up to eight managed NTP sources.');
  const used = new Set(); let preferred = 0;
  const lines=rows.map(row=>{
    if (!row || !validHost(row.host) || typeof row.prefer !== 'boolean' || Object.keys(row).some(k=>!['host','prefer'].includes(k))) throw Error('Invalid NTP source.');
    const host=row.host.toLowerCase(); if (used.has(host)) throw Error('Duplicate NTP source.'); used.add(host);
    if (row.prefer && ++preferred>1) throw Error('Only one managed source may be preferred.');
    return `server ${host} iburst${row.prefer?' prefer':''}`;
  });
  return NTP_HEADER + (lines.length ? lines.join('\n')+'\n' : '');
}
export function parseManagedNtp(text) {
  if (text === null) return [];
  if (!text.startsWith(NTP_HEADER)) throw Error('The managed NTP source file already contains external configuration.');
  const rows=text.slice(NTP_HEADER.length).split('\n').filter(Boolean).map(line=>{
    const m=line.match(/^server (\S+) iburst( prefer)?$/); if (!m) throw Error('Unexpected managed NTP source syntax.'); return {host:m[1],prefer:!!m[2]};
  });
  if (makeNtpSources(rows)!==text) throw Error('Unexpected managed NTP source format.');
  return rows;
}
