import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePmc, parsePtpConfig, parseTracking, parseSources, parsePhcLog, parsePhcSamples, selectPhcSample, parseHardware, parseServices, parseClockProcesses, collect, collectManagementStatus, settingsFromEnv } from '../monitor.mjs';
import { createMonitorServer } from '../server.mjs';
import { once } from 'node:events';

// Representative synthetic command output. These are test fixtures, not real measurements.
const config = `[global]\ndomainNumber 10\nnetwork_transport UDPv4\nclockClass 248\nuds_ro_address /var/run/ptp4lro\nsa_file /sensitive/location\n[ens1f1np1]\nserverOnly 1\n`;
const pmc = `sending: GET DEFAULT_DATA_SET\n    aabbcc.fffe.ddeeff-0 seq 0 RESPONSE MANAGEMENT DEFAULT_DATA_SET\n        clockIdentity aabbcc.fffe.ddeeff\n        domainNumber 10\n        clockClass 248\n        clockAccuracy 0xfe\n        priority1 128\n        priority2 128\n        numberPorts 1\nsending: GET PORT_DATA_SET\n    aabbcc.fffe.ddeeff-1 seq 1 RESPONSE MANAGEMENT PORT_DATA_SET\n        portIdentity aabbcc.fffe.ddeeff-1\n        portState MASTER\n        delayMechanism 1\nsending: GET TIME_PROPERTIES_DATA_SET\n    aabbcc.fffe.ddeeff-0 seq 2 RESPONSE MANAGEMENT TIME_PROPERTIES_DATA_SET\n        currentUtcOffset 37\n        currentUtcOffsetValid 1\n        ptpTimescale 1\nsending: GET PORT_PROPERTIES_NP\n    aabbcc.fffe.ddeeff-1 seq 3 RESPONSE MANAGEMENT PORT_PROPERTIES_NP\n        portIdentity aabbcc.fffe.ddeeff-1\n        interface ens1f1np1\n        timestamping HARDWARE\n`;
const tracking = `Reference ID    : C0000201 (192.0.2.1)\nStratum         : 2\nSystem time     : 0.000000100 seconds slow of NTP time\nLast offset     : -0.000003500 seconds\nRMS offset      : 0.000005100 seconds\nRoot dispersion : 0.000016000 seconds\nLeap status     : Normal\n`;
const sources = `MS Name/IP address         Stratum Poll Reach LastRx Last sample\n===============================================================================\n^* 192.0.2.1                    1   6   377    22    +2us[ +3us] +/- 20us\n^? 192.0.2.2                    2   6     0     -    +0ns[ +0ns] +/- 0ns\n`;
const hardware = 'Capabilities:\n hardware-transmit\n hardware-receive\n hardware-raw-clock\nPTP Hardware Clock: 3\n';
const services = 'Id=ptp-grandmaster.service\nDescription=PTP\nLoadState=loaded\nActiveState=active\nSubState=running\nMainPID=123\n\nId=ptp4l.service\nLoadState=not-found\nActiveState=inactive\n';

test('configuration allowlists fields, applies PTP defaults, and isolates ports', () => {
  const c = parsePtpConfig(config);
  assert.equal(c.global.domainNumber, '10'); assert.equal(c.global.time_stamping, 'hardware'); assert.equal(c.global.sa_file, undefined); assert.equal(c.ports[0].name, 'ens1f1np1'); assert.equal(c.ports[0].settings.serverOnly, '1');
});
test('PMC management data and hardware capability parsing', () => {
  const p = parsePmc(pmc); assert.equal(p.PORT_DATA_SET[0].fields.portState, 'MASTER'); assert.equal(p.TIME_PROPERTIES_DATA_SET[0].fields.currentUtcOffset, '37'); assert.equal(p.DEFAULT_DATA_SET[0].fields.domainNumber, '10');
  assert.deepEqual(parseHardware(hardware), { txHardware: true, rxHardware: true, rawHardware: true, phcDevice: '/dev/ptp3', providerIndex: null, providerQualifier: null, providerSource: null }); assert.equal(parseHardware('').phcDevice, null);
});
test('new ethtool provider format reported by Ubuntu 26.04', () => {
  const actualFormat = 'Capabilities:\n hardware-transmit\n hardware-receive\n hardware-raw-clock\nHardware timestamp provider index: 3\nHardware timestamp provider qualifier: Precise (IEEE 1588 quality)\nHardware timestamp source: MAC\n';
  const parsed = parseHardware(actualFormat); assert.equal(parsed.phcDevice, '/dev/ptp3'); assert.equal(parsed.providerIndex, 3); assert.equal(parsed.providerQualifier, 'Precise (IEEE 1588 quality)'); assert.equal(parsed.providerSource, 'MAC');
});
test('clock processes are identified independently of systemd service replies', () => {
  assert.deepEqual(parseClockProcesses(' 45 ptp4l\n 98 phc2sys\n 12 chronyd\n 14 bash\n 77 fakeptp4l'), [{ pid:45, name:'ptp4l' }, { pid:98, name:'phc2sys' }, { pid:12, name:'chronyd' }]);
});
test('Chrony tracking preserves offset signs and never reports absent data as locked', () => {
  const n = parseTracking(tracking); assert.equal(n.synchronized, true); assert.equal(n.lastOffsetSec, -0.0000035); assert.equal(n.systemOffsetSec, -0.0000001); assert.equal(parseTracking('').synchronized, false); assert.equal(parseTracking('Leap status : Not synchronised').synchronized, false);
  const s = parseSources(sources); assert.equal(s.length, 2); assert.equal(s[0].address, '192.0.2.1'); assert.equal(s[0].state, '*'); assert.equal(s[1].reach, '0');
});
test('PHC samples must be recent and from phc2sys', () => {
  const line = '2026-01-01T10:00:00+00:00 host phc2sys[123]: CLOCK_REALTIME phc offset -17 s2 freq +120 delay 600';
  assert.equal(parsePhcLog(line, Date.parse('2026-01-01T10:00:10Z')).offsetNs, -17); assert.equal(parsePhcLog(line, Date.parse('2026-01-01T11:00:00Z')), null); assert.equal(parsePhcLog(line.replace('phc2sys', 'ptp4l'), Date.parse('2026-01-01T10:00:10Z')), null);
});
test('phc2sys -u summary reports RMS, absolute max, frequency and clock-read delay without a fabricated signed offset', () => {
  const line = '2026-01-01T10:00:00+00:00 host phc2sys[123]: phc2sys[567.444]: eth0 rms  172 max  341 freq -21474 +/- 124 delay   323 +/-  3';
  const now = Date.parse('2026-01-01T10:00:10Z');
  const s = parsePhcLog(line, now);
  assert.equal(s.kind, 'summary'); assert.equal(s.clock, 'eth0'); assert.equal(s.rmsNs, 172); assert.equal(s.maxNs, 341); assert.equal(s.freqPpb, -21474); assert.equal(s.freqStdPpb, 124); assert.equal(s.delayNs, 323); assert.equal(s.delayStdNs, 3); assert.equal(s.offsetNs, undefined);
  assert.equal(parsePhcLog(line, Date.parse('2026-01-01T10:01:01Z')), null);
  const samples = parsePhcSamples(`${line}\n${line.replace('eth0', 'eth1')}`, now); assert.equal(samples.length, 2); assert.equal(selectPhcSample(samples, 'eth0', now).clock, 'eth0'); assert.equal(selectPhcSample(samples, 'eth2', now), null);
});
test('systemd multi-unit state parsing', () => { const s = parseServices(services); assert.equal(s.length, 2); assert.equal(s[0].mainPid, 123); assert.equal(s[1].load, 'not-found'); });
test('collector queries only read-only management commands and reports missing measurements', async () => {
  const settings = { configPath: '/config', runtimeDir: '/run/velvet', service: 'ptp-grandmaster.service', collectPhcLog: false };
  const calls = [];
  const runner = async (command, args) => { calls.push([command,args]); const stdout = command === 'pmc' ? pmc : command === 'chronyc' ? args.includes('tracking') ? tracking : sources : command === 'systemctl' ? services : command === 'ps' ? '102 phc2sys\n101 ptp4l' : hardware; return { ok: true, stdout, error: '' }; };
  const fs = { readFile: async path => path === '/config' ? config : 'up', mkdtemp: async () => '/run/velvet/p-test', rm: async () => {} };
  const result = await collect(settings, runner, fs);
  assert.equal(result.ptp.state, 'MASTER'); assert.equal(result.ptp.domain, 10); assert.equal(result.ptp.domainSource, 'live'); assert.equal(result.ntp.selected, '192.0.2.1'); assert.equal(result.hardware.phcDevice, '/dev/ptp3'); assert.equal(result.phc, null);
  assert.equal(result.processes[0].name, 'phc2sys'); assert.equal(result.services.length, 2);
  const args = calls.find(x => x[0] === 'pmc')[1]; assert.ok(args.includes('/var/run/ptp4lro')); assert.ok(args.includes('10')); assert.ok(args.filter(x => x.startsWith('GET ')).length === 4); assert.ok(!args.some(x => /^(SET|CMD) /.test(x)));
  const missing = await collect(settings, async () => ({ ok: false, stdout: '', error: 'unavailable' }), { ...fs, readFile: async () => { throw Error('missing'); } }); assert.equal(missing.ptp.available, false); assert.equal(missing.ptp.state, 'UNKNOWN'); assert.equal(missing.ntp.available, false); assert.equal(missing.phc, null);
  const recent = { clock:'ens1f1np1', kind:'summary', sampledAt:new Date().toISOString(), rmsNs:120, maxNs:310, freqPpb:-20000, freqStdPpb:100, delayNs:320, delayStdNs:2 };
  const withPhc = await collect({ ...settings, phcSnapshot:'/snapshot.json' }, runner, { ...fs, readFile: async p => p === '/snapshot.json' ? JSON.stringify({ samples:[recent] }) : fs.readFile(p) }); assert.equal(withPhc.phc.rmsNs, 120);
  const denied = await collect({ ...settings, phcSnapshot:'/snapshot.json' }, runner, { ...fs, readFile: async p => { if (p === '/snapshot.json') throw Object.assign(new Error('permission denied'), { code:'EACCES' }); return fs.readFile(p); } }); assert.equal(denied.phc, null); assert.match(denied.diagnostics.find(d => d.name === 'PHC offset').message, /not accessible/);
});
test('one-shot status collector uses standard PMC socket and only GET/show queries', async () => {
  const calls = [];
  const runner = async (command, args) => { calls.push([command,args]); return { ok:true, stdout:command.endsWith('/pmc') ? pmc : services, error:'' }; };
  const settings = { ...settingsFromEnv({}), configPath:'/config' };
  const fs = { readFile:async () => config };
  const report = await collectManagementStatus(settings, runner, fs);
  assert.equal(report.ptp.PORT_DATA_SET[0].fields.portState, 'MASTER');
  assert.equal(report.services[0].active, 'active');
  const args = calls[0][1];
  assert.deepEqual(args.slice(0,7), ['-u','-b','0','-d','10','-s','/var/run/ptp4lro']);
  assert.equal(args.includes('-i'), false);
  assert.ok(args.slice(7).every(x => x.startsWith('GET ')));
  assert.ok(calls.slice(1).every(([cmd,args]) => cmd === '/usr/bin/systemctl' && args.includes('show')));
  calls.length = 0;
  const invalid = await collectManagementStatus({ ...settings, socketOverride:'/run/ptp4l' }, runner, fs);
  assert.deepEqual(invalid.ptp, {});
  assert.ok(calls.every(([cmd]) => !cmd.endsWith('/pmc')));
});

test('dashboard reads status snapshots, rejects stale data and never falls back to PMC or systemctl', async () => {
  const calls = [];
  const runner = async (command, args) => { calls.push(command); return { ok:true, stdout:command === 'chronyc' ? args.includes('tracking') ? tracking : sources : command === 'ethtool' ? hardware : '', error:'' }; };
  const settings = { ...settingsFromEnv({}), configPath:'/config', statusSnapshot:'/status', phcSnapshot:null };
  const report = { generatedAt:new Date().toISOString(), ptp:parsePmc(pmc), services:parseServices(services), servicesOk:true };
  const fs = { readFile:async path => path === '/config' ? config : path === '/status' ? JSON.stringify(report) : 'up' };
  const result = await collect(settings, runner, fs);
  assert.equal(result.ptp.state, 'MASTER'); assert.equal(result.ptp.available, true); assert.equal(result.services[0].active, 'active');
  report.generatedAt = new Date(Date.now() - 61000).toISOString();
  const stale = await collect(settings, runner, fs);
  assert.equal(stale.ptp.state, 'UNKNOWN'); assert.equal(stale.services.length, 0); assert.match(stale.diagnostics.find(d=>d.name==='Services').message, /stale/);
  const missing = await collect(settings, runner, { readFile:async path => { if (path === '/status') throw Object.assign(new Error('missing'), { code:'ENOENT' }); return fs.readFile(path); } });
  assert.equal(missing.ptp.available, false); assert.match(missing.diagnostics.find(d=>d.name==='PTP management').message, /Enable the isolated status collector/);
  assert.ok(!calls.includes('pmc') && !calls.includes('systemctl'));
});

test('HTTP server serves dashboard and read-only API, rejects mutations and unknown paths', async t => {
  const server = createMonitorServer({ intervalMs: 100000, collectFn: async () => ({ timestamp: new Date().toISOString(), ntp: { available: true, synchronized: true, lastOffsetSec: 0.0001 }, phc: null }) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await fetch(base); assert.equal(home.status, 200); assert.match(await home.text(), /Velvet Open PTP/);
  const status = await fetch(`${base}/api/status`); assert.equal(status.status, 200); assert.equal((await status.json()).mode, 'read-only');
  const history = await fetch(`${base}/api/history`); assert.equal((await history.json()).points[0].ntpLastOffsetUs, 100);
  assert.equal((await fetch(`${base}/api/status`, { method: 'POST' })).status, 405); assert.equal((await fetch(`${base}/server.mjs`)).status, 404);
});
