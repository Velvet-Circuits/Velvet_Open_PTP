import { execFile } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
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

export function parsePhcLog(text, now = Date.now()) {
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!/\bphc2sys(?:\[|:|\s)/i.test(line)) continue;
    const m = line.match(/\boffset\s+([+-]?\d+)\s+s(\d+)\s+freq\s+([+-]?\d+)(?:\s+delay\s+(\d+))?/);
    const time = Date.parse(line.split(/\s/)[0]);
    if (m && Number.isFinite(time) && now - time >= -10000 && now - time <= 300000) return { offsetNs: Number(m[1]), servoState: Number(m[2]), freqPpb: Number(m[3]), delayNs: m[4] === undefined ? null : Number(m[4]), sampledAt: new Date(time).toISOString() };
  }
  return null;
}

export function parseHardware(text) {
  const clock = text.match(/PTP Hardware Clock:\s*(\d+)/i);
  return { txHardware: /\bhardware-transmit\b/i.test(text), rxHardware: /\bhardware-receive\b/i.test(text), rawHardware: /\bhardware-raw-clock\b/i.test(text), phcDevice: clock ? `/dev/ptp${clock[1]}` : null };
}

function run(file, args, timeout = 4000) {
  return new Promise(resolve => execFile(file, args, { timeout, maxBuffer: 256 * 1024, encoding: 'utf8', env: { ...process.env, LANG: 'C', LC_ALL: 'C' }, windowsHide: true }, (error, stdout = '', stderr = '') => resolve({ ok: !error, stdout, error: error ? (stderr.trim().slice(0, 300) || error.message.slice(0, 300)) : stderr.trim().slice(0, 300) })));
}

function integer(value, fallback, min, max) {
  const n = Number(value); return value != null && String(value).trim() !== '' && Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

const safeUnit = (name, fallback) => /^[\w.@-]+\.service$/.test(name ?? '') ? name : fallback;
const safeInterface = name => typeof name === 'string' && /^[A-Za-z0-9_.:-]{1,15}$/.test(name);

export function settingsFromEnv(env = process.env) {
  return { configPath: env.VELVET_PTP_CONFIG || '/etc/linuxptp/grandmaster.conf', domainOverride: env.VELVET_PTP_DOMAIN, socketOverride: env.VELVET_PTP_RO_SOCKET, interfaceOverride: env.VELVET_PTP_INTERFACE, runtimeDir: env.VELVET_RUNTIME_DIR || '/run/velvet-open-ptp', service: safeUnit(env.VELVET_PTP_SERVICE, 'ptp-grandmaster.service'), collectPhcLog: env.VELVET_PHC_LOG === '1' };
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
  const [ptpResult, trackingResult, sourcesResult, servicesResult, hwResult, phcResult] = await Promise.all([
    pmc(), runner('chronyc', ['-h', '127.0.0.1', '-n', 'tracking']), runner('chronyc', ['-h', '127.0.0.1', '-n', 'sources']),
    runner('systemctl', ['show', '--no-pager', '--property=Id,Description,LoadState,ActiveState,SubState,MainPID', '--', ...new Set([settings.service, 'ptp4l.service', 'phc2sys.service', 'chrony.service'])]),
    safeInterface(interfaceName) ? runner('ethtool', ['-T', interfaceName]) : Promise.resolve({ ok: false, stdout: '', error: 'Network interface not configured.' }),
    settings.collectPhcLog ? runner('journalctl', ['--unit', settings.service, '--unit', 'phc2sys.service', '--since=-5min', '--no-pager', '--output=short-iso', '--lines=200']) : Promise.resolve({ ok: false, stdout: '', error: 'Optional PHC journal monitoring is disabled.' })
  ]);
  const ptp = parsePmc(ptpResult.stdout);
  const ds = ptp.DEFAULT_DATA_SET?.[0]?.fields ?? {};
  const tp = ptp.TIME_PROPERTIES_DATA_SET?.[0]?.fields ?? {};
  const ports = (ptp.PORT_DATA_SET ?? []).map(p => { const identity = p.fields.portIdentity || p.identity; const prop = ptp.PORT_PROPERTIES_NP?.find(x => (x.fields.portIdentity || x.identity) === identity)?.fields; return { identity, state: p.fields.portState ?? null, interface: prop?.interface ?? null, delayMechanism: p.fields.delayMechanism ?? null, logSyncInterval: p.fields.logSyncInterval ?? null, timestamping: prop?.timestamping ?? null }; });
  const actualPorts = ports.filter(x => !['ptp4l', null].includes(x.interface) && /-(\d+)$/.test(x.identity) && !x.identity.endsWith('-0'));
  // Some releases omit PORT_PROPERTIES_NP: retain actual non-zero numbered ports.
  const visiblePorts = actualPorts.length ? actualPorts : ports.filter(x => !x.identity.endsWith('-0'));
  const state = visiblePorts.some(x => ['MASTER','SERVER'].includes(x.state?.toUpperCase())) ? 'MASTER' : visiblePorts.length ? visiblePorts.map(x => x.state || 'UNKNOWN').join(', ') : 'UNKNOWN';
  const ntp = parseTracking(trackingResult.stdout);
  const sources = parseSources(sourcesResult.stdout);
  const services = parseServices(servicesResult.stdout);
  let hardware = parseHardware(hwResult.stdout);
  let link = null;
  if (safeInterface(interfaceName)) { try { link = (await filesystem.readFile(`/sys/class/net/${interfaceName}/operstate`, 'utf8')).trim(); } catch {} }
  hardware = { ...hardware, interface: interfaceName, link, available: hwResult.ok };
  const phc = parsePhcLog(phcResult.stdout);
  issue('PTP management', Object.keys(ds).length && visiblePorts.length ? 'ok' : 'unavailable', Object.keys(ds).length && visiblePorts.length ? 'Read-only management replies received.' : ptpResult.error || 'No valid PTP dataset returned.');
  issue('NTP tracking', trackingResult.ok && ntp.available ? 'ok' : 'unavailable', trackingResult.ok && ntp.available ? 'Chrony tracking received.' : trackingResult.error || 'No tracking data.');
  issue('NTP sources', sourcesResult.ok ? 'ok' : 'unavailable', sourcesResult.ok ? 'Chrony source report received.' : sourcesResult.error);
  issue('Services', services.length ? 'ok' : 'unavailable', services.length ? 'Service states received.' : servicesResult.error || 'No service information.');
  issue('NIC capabilities', hwResult.ok ? 'ok' : 'unavailable', hwResult.ok ? 'ethtool report received.' : hwResult.error);
  issue('PHC offset', phc ? 'ok' : 'unavailable', phc ? 'Recent phc2sys servo log sample (not a client offset).' : phcResult.error || 'No valid recent phc2sys offset sample.');
  return { timestamp: new Date().toISOString(), config: config ? { ...config, path: settings.configPath } : null, ptp: { available: Object.keys(ds).length > 0 && visiblePorts.length > 0, domain: ds.domainNumber == null ? domain : integer(ds.domainNumber, domain, 0, 255), domainSource: ds.domainNumber == null ? (domain === null ? 'unknown' : 'configured') : 'live', state, clockIdentity: ds.clockIdentity ?? null, priority1: ds.priority1 ?? null, priority2: ds.priority2 ?? null, clockClass: ds.clockClass ?? null, clockAccuracy: ds.clockAccuracy ?? null, numberPorts: ds.numberPorts ?? null, utcOffset: tp.currentUtcOffset ?? null, utcOffsetValid: tp.currentUtcOffsetValid ?? null, ptpTimescale: tp.ptpTimescale ?? null, timeTraceable: tp.timeTraceable ?? null, frequencyTraceable: tp.frequencyTraceable ?? null, ports: visiblePorts }, ntp: { ...ntp, sources, selected: sources.find(s => s.state === '*')?.address ?? null }, hardware, phc, services, diagnostics };
}
