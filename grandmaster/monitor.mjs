import { execFile } from 'node:child_process';
import { readFile, mkdtemp, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const CONFIG_KEYS = ['domainNumber', 'network_transport', 'delay_mechanism', 'time_stamping', 'twoStepFlag', 'priority1', 'priority2', 'clockClass', 'clockAccuracy', 'logAnnounceInterval', 'logSyncInterval', 'logMinDelayReqInterval', 'ptp_minor_version', 'transportSpecific', 'uds_ro_address', 'serverOnly', 'masterOnly'];
const defaults = { domainNumber: '0', network_transport: 'UDPv4', delay_mechanism: 'E2E', time_stamping: 'hardware', twoStepFlag: '1', priority1: '128', priority2: '128', clockClass: '248', clockAccuracy: '0xFE', logAnnounceInterval: '1', logSyncInterval: '0', logMinDelayReqInterval: '0', transportSpecific: '0', uds_ro_address: '/var/run/ptp4lro' };

export function parsePtpConfig(text) {
  const global = Object.create(null), ports = Object.create(null);
  let section = global;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#')[0].trim();
    if (!line) continue;
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) { section = header[1] === 'global' ? global : (ports[header[1]] ??= Object.create(null)); continue; }
    const pair = line.match(/^(\S+)\s+(.+)$/);
    if (pair && CONFIG_KEYS.includes(pair[1])) section[pair[1]] = pair[2].trim();
  }
  return { global: { ...defaults, ...global }, explicitlySet: { ...global }, ports: Object.entries(ports).map(([name, settings]) => ({ name, settings: { ...settings } })) };
}

export function parsePmc(text) {
  const result = Object.create(null);
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = line.match(/^(\S+).*\bRESPONSE\s+MANAGEMENT\s+([A-Z0-9_]+)\s*$/);
    if (header) { current = { identity: header[1], fields: Object.create(null) }; (result[header[2]] ??= []).push(current); continue; }
    if (/^sending:|MANAGEMENT_ERROR_STATUS|\bRESPONSE\s+MANAGEMENT/.test(line)) { current = null; continue; }
    const pair = line.match(/^([A-Za-z][A-Za-z0-9_]*)\s+(.+)$/);
    if (current && pair) current.fields[pair[1]] = pair[2].trim();
  }
  return result;
}

export function parseTracking(text) {
  const fields = Object.create(null);
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([^:]+):\s*(.*?)\s*$/);
    if (m) fields[m[1].trim()] = m[2];
  }
  const seconds = name => { const val = fields[name]?.match(/^([+-]?[\d.]+(?:e[+-]?\d+)?)\s+seconds/i); return val && Number.isFinite(Number(val[1])) ? Number(val[1]) : null; };
  let systemOffset = seconds('System time');
  if (systemOffset !== null && /slow of NTP time/i.test(fields['System time'])) systemOffset = -Math.abs(systemOffset);
  const leap = fields['Leap status'] ?? null;
  return { available: !!leap, synchronized: leap === 'Normal' || leap === 'Insert second' || leap === 'Delete second', leap, reference: fields['Reference ID'] ?? null, stratum: fields.Stratum ?? null, lastOffsetSec: seconds('Last offset'), systemOffsetSec: systemOffset, rmsOffsetSec: seconds('RMS offset'), rootDelaySec: seconds('Root delay'), rootDispersionSec: seconds('Root dispersion'), refTime: fields['Ref time (UTC)'] ?? null, fields };
}

export function parseSources(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([\^=#])([*+\-?x~])\s+(\S+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (m) rows.push({ mode: m[1], state: m[2], address: m[3], stratum: Number(m[4]), poll: Number(m[5]), reach: m[6], lastRx: m[7], sample: m[8] });
  }
  return rows;
}

export function parseServices(text) {
  return text.trim().split(/\r?\n\s*\r?\n/).map(block => Object.fromEntries(block.split(/\r?\n/).filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))).filter(x => x.Id).map(x => ({ id: x.Id, load: x.LoadState, active: x.ActiveState, sub: x.SubState, description: x.Description, mainPid: Number(x.MainPID) || null }));
}

const freshPhc = (time, now) => Number.isFinite(time) && now - time >= -10000 && now - time <= 60000;

// Keep a bounded, overlapping journal window for history; the individual
// status card still uses only the newest sample of the selected clock.
export function parsePhcWindow(text, now = Date.now()) {
  const samples = [], seen = new Set(), clocks = new Set();
  for (const line of text.split(/\r?\n/).reverse()) {
    const time = Date.parse(line.split(/\s/)[0]);
    if (!freshPhc(time, now) || !/\bphc2sys(?:\[|:|\s)/i.test(line)) continue;
    // journal short-iso includes a process header and often a second linuxptp monotonic timestamp.
    const message = line.replace(/^.*?\bphc2sys(?:\[\d+\])?:\s*/, '').replace(/^phc2sys\[[\d.]+\]:\s*/, '');
    const summary = message.match(/^(\S+)\s+rms\s+(\d+)\s+max\s+(\d+)\s+freq\s+([+-]?\d+)\s+\+\/-\s+(\d+)(?:\s+delay\s+(\d+)\s+\+\/-\s+(\d+))?/);
    const individual = message.match(/^(\S+).*?\boffset\s+([+-]?\d+)\s+s(\d+)\s+freq\s+([+-]?\d+)(?:\s+delay\s+(\d+))?/);
    const m = summary || individual;
    if (!m || (!clocks.has(m[1]) && clocks.size >= 16)) continue;
    const common = { clock: m[1], sampledAt: new Date(time).toISOString() };
    const sample = summary ? { ...common, kind: 'summary', rmsNs: Number(m[2]), maxNs: Number(m[3]), freqPpb: Number(m[4]), freqStdPpb: Number(m[5]), delayNs: m[6] == null ? null : Number(m[6]), delayStdNs: m[7] == null ? null : Number(m[7]) } : { ...common, kind: 'individual', offsetNs: Number(m[2]), servoState: Number(m[3]), freqPpb: Number(m[4]), delayNs: m[5] == null ? null : Number(m[5]) };
    const key = `${sample.clock}\0${sample.sampledAt}\0${sample.kind}`;
    if (seen.has(key)) continue;
    seen.add(key); clocks.add(sample.clock); samples.push(sample);
    if (samples.length >= 200) break;
  }
  return samples;
}

export function parsePhcSamples(text, now = Date.now()) {
  const clocks = new Map();
  for (const sample of parsePhcWindow(text, now)) if (!clocks.has(sample.clock)) clocks.set(sample.clock, sample);
  return [...clocks.values()];
}

export function selectPhcHistory(samples, interfaceName, now = Date.now()) {
  const valid = Array.isArray(samples) ? samples.filter(s => s && typeof s.clock === 'string' && freshPhc(Date.parse(s.sampledAt), now) && (s.kind === 'summary' ? Number.isFinite(s.rmsNs) && s.rmsNs >= 0 && Number.isFinite(s.maxNs) && s.maxNs >= s.rmsNs : s.kind === 'individual' && Number.isFinite(s.offsetNs))) : [];
  const clocks = new Set(valid.map(s => s.clock));
  const clock = clocks.has(interfaceName) ? interfaceName : clocks.size === 1 ? valid[0].clock : null;
  if (!clock) return [];
  const selected = valid.filter(s => s.clock === clock).sort((a,b) => Date.parse(a.sampledAt) - Date.parse(b.sampledAt));
  const kind = selected.at(-1)?.kind;
  return selected.filter(s => s.kind === kind).slice(-200);
}
export function selectPhcSample(samples, interfaceName, now = Date.now()) { return selectPhcHistory(samples, interfaceName, now).at(-1) ?? null; }

export function parsePhcLog(text, now = Date.now()) { return selectPhcSample(parsePhcSamples(text, now), null, now); }

export function parseHardware(text) {
  const legacyClock = text.match(/PTP Hardware Clock:\s*(\d+)/i);
  // Recent ethtool versions expose the PHC index as the timestamp provider index.
  const provider = text.match(/Hardware timestamp provider index:\s*(\d+)/i);
  const clock = legacyClock || provider;
  const qualifier = text.match(/Hardware timestamp provider qualifier:\s*([^\r\n]+)/i);
  const source = text.match(/Hardware timestamp source:\s*([^\r\n]+)/i);
  return { txHardware: /\bhardware-transmit\b/i.test(text), rxHardware: /\bhardware-receive\b/i.test(text), rawHardware: /\bhardware-raw-clock\b/i.test(text), phcDevice: clock ? `/dev/ptp${clock[1]}` : null, providerIndex: provider ? Number(provider[1]) : null, providerQualifier: qualifier?.[1].trim() ?? null, providerSource: source?.[1].trim() ?? null };
}

export function parseClockProcesses(text) {
  return text.split(/\r?\n/).flatMap(line => { const m = line.trim().match(/^(\d+)\s+(ptp4l|phc2sys|chronyd)$/); return m ? [{ pid: Number(m[1]), name: m[2] }] : []; });
}

function run(file, args, timeout = 4000) {
  return new Promise(resolve => execFile(file, args, { timeout, maxBuffer: 256 * 1024, encoding: 'utf8', env: { ...process.env, LANG: 'C', LC_ALL: 'C' }, windowsHide: true }, (error, stdout = '', stderr = '') => resolve({ ok: !error, stdout, error: error ? (stderr.trim().slice(0, 300) || error.message.slice(0, 300)) : stderr.trim().slice(0, 300) })));
}

function integer(value, fallback, min, max) {
  const n = Number(value); return value != null && String(value).trim() !== '' && Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

const safeUnit = (name, fallback) => /^[\w.@-]+\.service$/.test(name ?? '') ? name : fallback;
const safeInterface = name => typeof name === 'string' && /^[A-Za-z0-9_.:-]{1,15}$/.test(name);

export async function discoverInterfaces(runner=run, filesystem={readFile,readdir}) {
  const names=(await filesystem.readdir('/sys/class/net')).filter(name=>name!=='lo'&&safeInterface(name)).sort().slice(0,32);
  return Promise.all(names.map(async name=>{
    let link=null;try{link=(await filesystem.readFile(`/sys/class/net/${name}/operstate`,'utf8')).trim();}catch{}
    const r=await runner('ethtool',['-T',name]);const h=parseHardware(r.stdout);
    return {name,link,available:r.ok,phcDevice:h.phcDevice,hardwareTimestamping:r.ok&&h.txHardware&&h.rxHardware&&h.rawHardware};
  }));
}

export function settingsFromEnv(env = process.env) {
  return { configPath: env.VELVET_PTP_CONFIG || '/etc/linuxptp/grandmaster.conf', domainOverride: env.VELVET_PTP_DOMAIN, socketOverride: env.VELVET_PTP_RO_SOCKET, interfaceOverride: env.VELVET_PTP_INTERFACE, runtimeDir: env.VELVET_RUNTIME_DIR || '/run/velvet-open-ptp', service: safeUnit(env.VELVET_PTP_SERVICE, 'ptp-grandmaster.service'), statusSnapshot: '/run/velvet-open-ptp-status/latest.json', phcSnapshot: env.VELVET_PHC_SNAPSHOT || '/run/velvet-open-ptp-phc/latest.json', collectPhcLog: env.VELVET_PHC_LOG === '1' };
}

// Used by the one-shot collector, never by an HTTP request. Root's standard
// PMC reply socket is permitted by the distribution's ptp4l AppArmor profile.
export async function collectManagementStatus(settings, runner = run, filesystem = { readFile }) {
  let g = {};
  try { g = parsePtpConfig(await filesystem.readFile(settings.configPath, 'utf8')).global; } catch {}
  const domain = integer(settings.domainOverride ?? g.domainNumber, null, 0, 255);
  const socket = settings.socketOverride || g.uds_ro_address || '/var/run/ptp4lro';
  const transport = integer(g.transportSpecific, 0, 0, 255);
  const validSocket = socket.startsWith('/') && socket.length <= 95 && !/\0/.test(socket) && !['/run/ptp4l', '/var/run/ptp4l'].includes(socket);
  const units = [...new Set([safeUnit(settings.service, 'ptp-grandmaster.service'), 'ptp4l.service', 'phc2sys.service', 'chrony.service'])];
  const [ptpResult, ...serviceResults] = await Promise.all([
    domain !== null && validSocket ? runner('/usr/sbin/pmc', ['-u', '-b', '0', '-d', String(domain), ...(transport ? ['-t', transport.toString(16)] : []), '-s', socket, 'GET DEFAULT_DATA_SET', 'GET PORT_DATA_SET', 'GET TIME_PROPERTIES_DATA_SET', 'GET PORT_PROPERTIES_NP'], 8000) : Promise.resolve({ ok: false, stdout: '' }),
    ...units.map(unit => runner('/usr/bin/systemctl', ['--system', 'show', '--no-pager', '--property=Id,Description,LoadState,ActiveState,SubState,MainPID', '--', unit]))
  ]);
  const ptp = parsePmc(ptpResult.stdout);
  const datasets = Object.fromEntries(['DEFAULT_DATA_SET', 'PORT_DATA_SET', 'TIME_PROPERTIES_DATA_SET', 'PORT_PROPERTIES_NP'].filter(k => ptp[k]).map(k => [k, ptp[k]]));
  const services = [...new Map(serviceResults.flatMap(r => parseServices(r.stdout)).filter(s => units.includes(s.id)).map(s => [s.id, s])).values()];
  return { generatedAt: new Date().toISOString(), ptp: datasets, services, servicesOk: serviceResults.every(r => r.ok), ptpError: domain === null ? 'PTP domain not known.' : !validSocket ? 'Invalid read-only PTP socket.' : !Object.keys(datasets).length ? 'No PTP management replies received by the collector.' : '', servicesError: services.length ? '' : 'No systemd service replies received by the collector.' };
}

async function loadManagementStatus(path, filesystem) {
  const unavailable = message => ({ ptp: {}, services: [], servicesOk: false, ptpError: message, servicesError: message });
  try {
    const report = JSON.parse(await filesystem.readFile(path, 'utf8'));
    const age = Date.now() - Date.parse(report.generatedAt);
    if (!Number.isFinite(age) || age < -10000 || age > 60000) return unavailable('Management collector snapshot is stale. Check its timer and service.');
    if (!report.ptp || typeof report.ptp !== 'object' || Array.isArray(report.ptp) || !Array.isArray(report.services) || Object.values(report.ptp).some(rows => !Array.isArray(rows) || rows.some(row => !row || typeof row.identity !== 'string' || !row.fields || typeof row.fields !== 'object')) || report.services.some(s => !s || typeof s.id !== 'string')) return unavailable('Invalid management collector snapshot.');
    return report;
  } catch (e) {
    return unavailable(e.code === 'ENOENT' ? 'Enable the isolated status collector with deploy/enable-status-monitoring.sh.' : 'Cannot read management collector snapshot. Check its service and permissions.');
  }
}

export async function collect(settings, runner = run, filesystem = { readFile, mkdtemp, rm }) {
  const diagnostics = [];
  const issue = (name, status, message) => diagnostics.push({ name, status, message });
  let config = null;
  try { config = parsePtpConfig(await filesystem.readFile(settings.configPath, 'utf8')); issue('PTP configuration', 'ok', settings.configPath); }
  catch { issue('PTP configuration', 'unavailable', 'Cannot read the configured file. Supply the actual path and read permissions.'); }
  const g = config?.global ?? {};
  const domain = integer(settings.domainOverride ?? g.domainNumber, null, 0, 255);
  const socket = settings.socketOverride || g.uds_ro_address || '/var/run/ptp4lro';
  const transport = integer(g.transportSpecific, 0, 0, 255);
  const interfaceName = settings.interfaceOverride || config?.ports.find(p => safeInterface(p.name) && !p.name.startsWith('/'))?.name || null;
  const pmc = async () => {
    if (domain === null) return { ok: false, stdout: '', error: 'PTP domain not known; set VELVET_PTP_DOMAIN or supply the configuration file.' };
    if (!socket.startsWith('/') || socket.length > 95 || /\0/.test(socket)) return { ok: false, stdout: '', error: 'Invalid read-only socket path.' };
    let dir;
    try { dir = await filesystem.mkdtemp(join(settings.runtimeDir, 'p-')); return await runner('pmc', ['-u', '-b', '0', '-d', String(domain), '-t', transport.toString(16), '-i', join(dir, 'c'), '-s', socket, 'GET DEFAULT_DATA_SET', 'GET PORT_DATA_SET', 'GET TIME_PROPERTIES_DATA_SET', 'GET PORT_PROPERTIES_NP'], 8000); }
    catch(e) { return { ok: false, stdout: '', error: e.message.slice(0, 300) }; }
    finally { if (dir) await filesystem.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  };
  const units = [...new Set([settings.service, 'ptp4l.service', 'phc2sys.service', 'chrony.service'])];
  const getServices = async () => {
    // Query units separately: one unavailable unit must not hide other replies.
    const results = await Promise.all(units.map(unit => runner('systemctl', ['--system', 'show', '--no-pager', '--property=Id,Description,LoadState,ActiveState,SubState,MainPID', '--', unit])));
    return { stdout: results.map(r => r.stdout.trim()).filter(Boolean).join('\n\n'), error: results.map(r => r.error).filter(Boolean).at(0) || '', ok: results.every(r => r.ok) };
  };
  const status = settings.statusSnapshot ? await loadManagementStatus(settings.statusSnapshot, filesystem) : null;
  const [ptpResult, trackingResult, sourcesResult, servicesResult, hwResult, phcResult, processResult] = await Promise.all([
    status ? { error: status.ptpError } : pmc(), runner('chronyc', ['-h', '127.0.0.1', '-n', 'tracking']), runner('chronyc', ['-h', '127.0.0.1', '-n', 'sources']),
    status ? { ok: status.servicesOk, error: status.servicesError } : getServices(),
    safeInterface(interfaceName) ? runner('ethtool', ['-T', interfaceName]) : Promise.resolve({ ok: false, stdout: '', error: 'Network interface not configured.' }),
    settings.collectPhcLog ? runner('journalctl', ['--since=-5min', '--no-pager', '--output=short-iso-precise', '--lines=200', '_COMM=phc2sys']) : Promise.resolve({ ok: false, stdout: '', error: 'Optional PHC journal monitoring is disabled.' }),
    runner('ps', ['-eo', 'pid=,comm='])
  ]);
  const ptp = status ? status.ptp : parsePmc(ptpResult.stdout);
  const ds = ptp.DEFAULT_DATA_SET?.[0]?.fields ?? {};
  const tp = ptp.TIME_PROPERTIES_DATA_SET?.[0]?.fields ?? {};
  const ports = (ptp.PORT_DATA_SET ?? []).map(p => { const identity = p.fields.portIdentity || p.identity; const prop = ptp.PORT_PROPERTIES_NP?.find(x => (x.fields.portIdentity || x.identity) === identity)?.fields; return { identity, state: p.fields.portState ?? null, interface: prop?.interface ?? null, delayMechanism: p.fields.delayMechanism ?? null, logSyncInterval: p.fields.logSyncInterval ?? null, timestamping: prop?.timestamping ?? null }; });
  const actualPorts = ports.filter(x => !['ptp4l', null].includes(x.interface) && /-(\d+)$/.test(x.identity) && !x.identity.endsWith('-0'));
  // Some releases omit PORT_PROPERTIES_NP: retain actual non-zero numbered ports.
  const visiblePorts = actualPorts.length ? actualPorts : ports.filter(x => !x.identity.endsWith('-0'));
  const state = visiblePorts.some(x => ['MASTER','SERVER'].includes(x.state?.toUpperCase())) ? 'MASTER' : visiblePorts.length ? visiblePorts.map(x => x.state || 'UNKNOWN').join(', ') : 'UNKNOWN';
  const ntp = parseTracking(trackingResult.stdout);
  const sources = parseSources(sourcesResult.stdout);
  const services = status ? status.services : [...new Map(parseServices(servicesResult.stdout).map(s => [s.id, s])).values()];
  const processes = parseClockProcesses(processResult.stdout);
  let hardware = parseHardware(hwResult.stdout);
  let link = null;
  if (safeInterface(interfaceName)) { try { link = (await filesystem.readFile(`/sys/class/net/${interfaceName}/operstate`, 'utf8')).trim(); } catch {} }
  hardware = { ...hardware, interface: interfaceName, link, available: hwResult.ok };
  let phc = null, phcSamples = [];
  let phcNote = 'Install and enable the isolated PHC journal collector to obtain servo measurements.';
  if (settings.phcSnapshot) {
    try { const report = JSON.parse(await filesystem.readFile(settings.phcSnapshot, 'utf8')); phcSamples = selectPhcHistory(report.samples, interfaceName); phc = phcSamples.at(-1) ?? null; phcNote = phc ? 'Recent phc2sys measurement from the isolated collector.' : 'PHC collector has no recent unambiguous measurement.'; }
    catch (e) { if (['EACCES','EPERM'].includes(e.code)) phcNote = 'PHC snapshot exists but is not accessible to the dashboard. Run the PHC monitoring setup again or check directory permissions.'; else if (e instanceof SyntaxError) phcNote = 'PHC snapshot contains invalid JSON.'; else if (e.code !== 'ENOENT') phcNote = `PHC snapshot read failed (${e.code || 'unknown error'}).`; }
  }
  if (!phc && settings.collectPhcLog) { phcSamples = selectPhcHistory(parsePhcWindow(phcResult.stdout), interfaceName); phc = phcSamples.at(-1) ?? null; phcNote = phc ? 'Recent phc2sys measurement from journal.' : phcResult.error || 'No recent unambiguous phc2sys measurement.'; }
  issue('PTP management', Object.keys(ds).length && visiblePorts.length ? 'ok' : 'unavailable', Object.keys(ds).length && visiblePorts.length ? 'Read-only management replies received.' : ptpResult.error || 'No valid PTP dataset returned. Check the read-only socket and collector service.');
  issue('NTP tracking', trackingResult.ok && ntp.available ? 'ok' : 'unavailable', trackingResult.ok && ntp.available ? 'Chrony tracking received.' : trackingResult.error || 'No tracking data.');
  issue('NTP sources', sourcesResult.ok ? 'ok' : 'unavailable', sourcesResult.ok ? 'Chrony source report received.' : sourcesResult.error);
  issue('Services', services.length ? (servicesResult.ok ? 'ok' : 'partial') : 'unavailable', services.length ? 'Service state replies received; missing units may be unavailable.' : servicesResult.error || 'No service information.');
  issue('Clock processes', processResult.ok ? 'ok' : 'unavailable', processResult.ok ? `${processes.length} ptp4l/phc2sys/chronyd process(es) visible; process presence does not prove service health or lock.` : processResult.error);
  issue('NIC capabilities', hwResult.ok ? 'ok' : 'unavailable', hwResult.ok ? 'ethtool report received.' : hwResult.error);
  issue('PHC offset', phc ? 'ok' : 'unavailable', phcNote);
  return { timestamp: new Date().toISOString(), config: config ? { ...config, path: settings.configPath } : null, ptp: { available: Object.keys(ds).length > 0 && visiblePorts.length > 0, domain: ds.domainNumber == null ? domain : integer(ds.domainNumber, domain, 0, 255), domainSource: ds.domainNumber == null ? (domain === null ? 'unknown' : 'configured') : 'live', state, clockIdentity: ds.clockIdentity ?? null, priority1: ds.priority1 ?? null, priority2: ds.priority2 ?? null, clockClass: ds.clockClass ?? null, clockAccuracy: ds.clockAccuracy ?? null, numberPorts: ds.numberPorts ?? null, utcOffset: tp.currentUtcOffset ?? null, utcOffsetValid: tp.currentUtcOffsetValid ?? null, ptpTimescale: tp.ptpTimescale ?? null, timeTraceable: tp.timeTraceable ?? null, frequencyTraceable: tp.frequencyTraceable ?? null, ports: visiblePorts }, ntp: { ...ntp, sources, selected: sources.find(s => s.state === '*')?.address ?? null }, hardware, phc, phcSamples, services, processes, diagnostics };
}
