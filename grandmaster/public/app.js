import { rollingWindow, windowedPoints, axisScale, axisLabel } from './chart-model.js';
import { grandmasterState } from './service-model.js';
const $ = id => document.getElementById(id);
const dash = '—';
const present = value => value === null || value === undefined || value === '' ? dash : String(value);
const number = (value, decimals = 2, suffix = '') => typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(decimals)}${suffix}` : dash;
const yesNo = (value, known = true) => known ? (value ? 'Yes' : 'No') : dash;
let lastSnapshot = null, lastUnit = null, history = [], phcHistory = [], busy = false;
let historyMinutes = 10, pollIntervalMs = 10000;
try { if (localStorage.getItem('velvet-chart-minutes') === '20') historyMinutes = 20; } catch {}
$('chart-window').value = String(historyMinutes);

function value(id, text, tone) { const el = $(id); el.textContent = present(text); el.classList.remove('good', 'warn', 'bad'); if (tone) el.classList.add(tone); }
function fields(id, pairs) {
  $(id).replaceChildren(...pairs.flatMap(([label, val]) => { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = label; dd.textContent = present(val); return [dt, dd]; }));
}
function table(id, rows, columns) {
  const body = $(id);
  if (!rows.length) { const tr = document.createElement('tr'), td = document.createElement('td'); td.colSpan = columns; td.textContent = 'No data available'; tr.append(td); body.replaceChildren(tr); return; }
  body.replaceChildren(...rows.map(row => { const tr = document.createElement('tr'); row.forEach(cell => { const td = document.createElement('td'); td.textContent = present(cell); tr.append(td); }); return tr; }));
}
function list(id, rows, diagnostic = false) {
  $(id).replaceChildren(...(rows.length ? rows : [{ name: 'No data available', state: 'unknown' }]).map(row => {
    const item = document.createElement('div'), label = document.createElement('span'), status = document.createElement('span'); item.className = diagnostic ? 'diagnostic-row' : 'service-row'; label.textContent = row.name;
    if (row.message) { const small = document.createElement('small'); small.textContent = row.message; label.append(small); }
    status.textContent = row.state; status.className = `status-label ${['active','ok'].includes(row.state) ? 'good' : row.state === 'failed' ? 'bad' : 'warn'}`; item.append(label, status); return item;
  }));
}
function render(snapshot, meta) {
  lastSnapshot = snapshot; lastUnit = meta.grandmasterUnit; $('download').disabled = false;
  const p = snapshot.ptp || {}, ntp = snapshot.ntp || {}, hw = snapshot.hardware || {}, phc = snapshot.phc, g = snapshot.config?.global || {}, stamp = Date.parse(snapshot.timestamp);
  const old = !Number.isFinite(stamp) || Date.now() - stamp > Math.max(45000, (meta.intervalMs || 10000) + 20000) || !!meta.lastFailure;
  $('sample-status').textContent = `Last sample ${Number.isFinite(stamp) ? new Date(stamp).toLocaleString() : 'unknown'}${old ? ' · stale or monitor error' : ''}`;
  const master = p.available && p.state === 'MASTER';
  const service = grandmasterState(snapshot, lastUnit, old);
  const stopped = service === 'stopped';
  const transition = ['starting','stopping','failed'].includes(service);
  value('overall', old ? 'STALE' : stopped || transition ? service.toUpperCase() : master && ntp.synchronized ? 'RUNNING' : 'CHECK STATUS',
    old ? 'warn' : stopped ? '' : service === 'failed' ? 'bad' : transition || !master || !ntp.synchronized ? 'warn' : 'good');
  value('metric-state', stopped ? 'Stopped' : p.available ? p.state : 'Unavailable', stopped ? '' : master && !old ? 'good' : 'warn');
  value('metric-domain', `Domain ${present(p.domain)}${p.domainSource === 'configured' ? ' (configured)' : ''}`);
  value('metric-ntp', !ntp.available ? 'Unavailable' : ntp.synchronized ? 'Synchronized' : 'Unsynchronized', ntp.synchronized && !old ? 'good' : 'warn');
  value('metric-stratum', `Stratum ${present(ntp.stratum)}${ntp.selected ? ' · ' + ntp.selected : ''}`);
  const summary = phc?.kind === 'summary';
  value('metric-phc-heading', summary ? 'PHC RMS offset' : 'PHC servo offset');
  value('metric-phc', phc ? number(summary ? phc.rmsNs : phc.offsetNs, 0, ' ns') : dash);
  value('metric-phc-note', phc ? `${summary ? `Max ${phc.maxNs} ns` : `Servo s${phc.servoState}`} · ${new Date(phc.sampledAt).toLocaleTimeString()}` : 'No recent phc2sys sample');
  const capable = hw.available && hw.txHardware && hw.rxHardware && hw.rawHardware;
  value('metric-hw', !hw.available ? 'Unknown' : capable ? 'Supported' : 'Limited', capable ? 'good' : 'warn');
  value('metric-interface', `Interface ${present(hw.interface)}`);
  fields('ptp-fields', [['Clock identity', p.clockIdentity], ['Domain', p.domain == null ? dash : `${p.domain} (${p.domainSource})`], ['Clock class', p.clockClass], ['Clock accuracy code', p.clockAccuracy], ['Priority 1 / 2', p.priority1 == null ? dash : `${p.priority1} / ${present(p.priority2)}`], ['UTC offset', p.utcOffset == null ? dash : `${p.utcOffset} s`], ['UTC offset valid', p.utcOffsetValid], ['PTP timescale', p.ptpTimescale], ['Time traceable', p.timeTraceable], ['Frequency traceable', p.frequencyTraceable]]);
  fields('config-fields', [['Network transport', g.network_transport], ['Delay mechanism', g.delay_mechanism], ['Timestamping mode', g.time_stamping], ['Clock mode', g.twoStepFlag == null ? dash : g.twoStepFlag === '1' ? 'Two-step' : 'One-step'], ['Sync log interval', g.logSyncInterval], ['Announce log interval', g.logAnnounceInterval], ['Min delay request log interval', g.logMinDelayReqInterval], ['PTP minor version', g.ptp_minor_version], ['Transport specific', g.transportSpecific], ['Read-only socket', g.uds_ro_address]]);
  $('config-note').textContent = snapshot.config ? `${snapshot.config.path} · selected global settings including defaults; not a live configuration editor.` : 'Configuration file unavailable.';
  table('ports-body', (p.ports || []).map(x => [x.identity, x.interface, x.state, x.timestamping]), 4);
  fields('ntp-fields', [['Reference ID', ntp.reference], ['Selected source', ntp.selected], ['Stratum', ntp.stratum], ['Leap status', ntp.leap], ['System time vs NTP', number(ntp.systemOffsetSec == null ? null : ntp.systemOffsetSec * 1e6, 2, ' µs')], ['Last offset', number(ntp.lastOffsetSec == null ? null : ntp.lastOffsetSec * 1e6, 2, ' µs')], ['RMS offset', number(ntp.rmsOffsetSec == null ? null : ntp.rmsOffsetSec * 1e6, 2, ' µs')], ['Root dispersion', number(ntp.rootDispersionSec == null ? null : ntp.rootDispersionSec * 1e6, 2, ' µs')], ['Reference time UTC', ntp.refTime]]);
  const sourceState = { '*': 'Selected', '+': 'Combined', '-': 'Not combined', '?': 'Unreachable / undecided', x: 'Falseticker', '~': 'Variable' };
  table('sources-body', (ntp.sources || []).map(x => [x.address, sourceState[x.state] || x.state, x.stratum, x.reach, x.lastRx]), 5);
  const serviceRows = (snapshot.services || []).map(x => ({ name: x.id, state: x.load === 'not-found' ? 'not installed' : x.active || 'unknown' }));
  const processRows = ['ptp4l', 'phc2sys', 'chronyd'].flatMap(name => { const matches = (snapshot.processes || []).filter(p => p.name === name); return matches.length ? [{ name: `${name} · PID ${matches.map(p => p.pid).join(', ')}`, state: 'detected' }] : []; });
  list('services-list', [...(serviceRows.length ? serviceRows : [{ name: 'systemd service status', state: 'unavailable' }]), ...processRows]);
  fields('hardware-fields', [['Network interface', hw.interface], ['Link state', hw.link], ['PHC device', hw.phcDevice], ['Timestamp provider index', hw.providerIndex], ['Timestamp provider qualifier', hw.providerQualifier], ['Timestamp source', hw.providerSource], ['Hardware TX capability', yesNo(hw.txHardware, hw.available)], ['Hardware RX capability', yesNo(hw.rxHardware, hw.available)], ['Raw hardware clock capability', yesNo(hw.rawHardware, hw.available)]]);
  fields('phc-fields', [['Clock', phc?.clock], ['Measurement mode', phc ? summary ? 'Summary' : 'Individual sample' : dash], ['RMS offset', number(phc?.rmsNs, 0, ' ns')], ['Max absolute offset', number(phc?.maxNs, 0, ' ns')], ['Signed offset', number(phc?.offsetNs, 0, ' ns')], ['Frequency correction', number(phc?.freqPpb, 0, ' ppb')], ['Frequency standard deviation', number(phc?.freqStdPpb, 0, ' ppb')], ['Clock reading delay', number(phc?.delayNs, 0, ' ns')], ['Delay standard deviation', number(phc?.delayStdNs, 0, ' ns')], ['Sample time', phc?.sampledAt ? new Date(phc.sampledAt).toLocaleString() : dash]]);
  list('diagnostics-list', (snapshot.diagnostics || []).map(x => ({ name: x.name, state: x.status, message: x.message })), true);
  window.dispatchEvent(new CustomEvent('velvet:status',{detail:{snapshot,unit:lastUnit,stale:old}}));
}

function chart(id, field, color, baseUnit, timeWindow, secondary = null, nonnegative = false, phcRows = null) {
  const c = $(id), ctx = c.getContext('2d'), width = c.clientWidth, height = c.clientHeight;
  if (!width || !height) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2); c.width = width * dpr; c.height = height * dpr; ctx.scale(dpr, dpr);
  const timed = Array.isArray(phcRows);
  const extract = key => windowedPoints(timed ? phcRows : history, key,
    timed ? (nonnegative ? 15000 : 3000) : pollIntervalMs * 1.5 + 5000, timeWindow, !timed);
  const series = [{ points: extract(field), color }, ...(secondary ? [{ points: extract(secondary.field), color: secondary.color }] : [])];
  const points = series.flatMap(s => s.points);
  ctx.font = '11px system-ui'; ctx.fillStyle = '#9a9daf';
  const { bound, unit, factor } = axisScale(points, baseUnit);
  value(id + '-unit', unit);
  const { start, end } = timeWindow;
  const fractions = nonnegative ? [0,.25,.5,.75,1] : [-1,-.5,0,.5,1];
  const labels = fractions.map(f => axisLabel(bound * f, factor));
  const left = Math.max(42, ...labels.map(label => ctx.measureText(label).width + 12)), right = 12, top = 13, bottom = 23, w = Math.max(1, width - left - right), h = height - top - bottom;
  const xx = p => left + (p.time-start) / (end-start) * w, yy = v => top + (bound - v) / ((nonnegative ? 1 : 2) * bound) * h;
  ctx.textAlign = 'right';
  for (const [i, fraction] of fractions.entries()) { const y = yy(bound * fraction); ctx.strokeStyle = fraction === 0 ? '#44465b' : '#2b2e3c'; ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(width - right, y); ctx.stroke(); ctx.fillText(labels[i], left - 6, y + 3); }
  for (const s of series) { ctx.strokeStyle = s.color; ctx.fillStyle = s.color; ctx.lineWidth = 1.8; for (let i = 0; i < s.points.length; i++) { const p = s.points[i]; if (i && p.connect) { ctx.beginPath(); ctx.moveTo(xx(s.points[i - 1]), yy(s.points[i - 1].value)); ctx.lineTo(xx(p), yy(p.value)); ctx.stroke(); } else { ctx.beginPath(); ctx.arc(xx(p), yy(p.value), 2, 0, Math.PI * 2); ctx.fill(); } } }
  ctx.fillStyle = '#9a9daf';
  const ticks = w >= 460 ? [0,.25,.5,.75,1] : w >= 180 ? [0,.5,1] : [0,1];
  for (const f of ticks) { ctx.textAlign = f === 0 ? 'left' : f === 1 ? 'right' : 'center'; ctx.fillText(new Date(start + (end-start)*f).toLocaleTimeString(), left+w*f, height-4); }
  if (!points.length) { ctx.textAlign = 'center'; ctx.fillText('No measurements in this window', left+w/2, top+h/2); }
  c.setAttribute('aria-label', `Last ${historyMinutes} minutes, ${unit}, ${points.length} values`);
}
function charts() { const timeWindow = rollingWindow(history, phcHistory, historyMinutes); chart('ntp-chart', 'ntpLastOffsetUs', '#b7a3ff', 'µs', timeWindow); const summary = lastSnapshot?.phc?.kind === 'summary' || (!lastSnapshot?.phc && phcHistory.some(x => Number.isFinite(x.phcRmsNs))); value('phc-chart-title', summary ? 'PHC RMS and maximum offset' : 'PHC servo offset'); value('phc-chart-note', summary ? 'Green: RMS · amber: maximum absolute offset. Local servo statistics.' : 'phc2sys servo samples; not a remote client\'s offset.'); if (summary) chart('phc-chart', 'phcRmsNs', '#57d6a0', 'ns', timeWindow, { field: 'phcMaxNs', color: '#f6bf66' }, true, phcHistory); else chart('phc-chart', 'phcOffsetNs', '#57d6a0', 'ns', timeWindow, null, false, phcHistory); }
async function refresh() {
  if (busy) return; busy = true;
  try {
    const [statusResponse, historyResponse] = await Promise.all([fetch('/api/status', { cache: 'no-store', signal: AbortSignal.timeout(6000) }), fetch('/api/history', { cache: 'no-store', signal: AbortSignal.timeout(6000) })]);
    const meta = await statusResponse.json(), samples = await historyResponse.json();
    pollIntervalMs = Number.isFinite(meta.intervalMs) ? meta.intervalMs : 10000;
    if (meta.snapshot) render(meta.snapshot, meta); else { lastUnit=meta.grandmasterUnit; value('overall', 'WAITING', 'warn'); value('sample-status', meta.lastFailure || 'Waiting for first sample.'); window.dispatchEvent(new CustomEvent('velvet:status',{detail:{snapshot:null,unit:lastUnit,stale:true}})); }
    history = Array.isArray(samples.points) ? samples.points : [];
    phcHistory = Array.isArray(samples.phcPoints) ? samples.phcPoints : history.filter(p => p.phcSampledAt).map(p => ({ ...p, timestamp: p.phcSampledAt })); charts();
  } catch { value('overall', 'DISCONNECTED', 'bad'); value('sample-status', 'The dashboard could not reach the monitoring service. Displayed values may be stale.'); window.dispatchEvent(new CustomEvent('velvet:status',{detail:{snapshot:lastSnapshot,unit:lastUnit,stale:true}})); }
  finally { busy = false; }
}
$('download').addEventListener('click', () => { if (!lastSnapshot) return; const url = URL.createObjectURL(new Blob([JSON.stringify({ version: '0.3.7', snapshot: lastSnapshot, history, phcHistory }, null, 2)], { type: 'application/json' })); const a = document.createElement('a'); a.href = url; a.download = `velvet-open-ptp-${Date.now()}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); });
$('scan-interfaces').addEventListener('click',async()=>{const btn=$('scan-interfaces');btn.disabled=true;value('scan-note','Scanning network interfaces…');try{const res=await fetch('/api/interfaces',{signal:AbortSignal.timeout(15000),cache:'no-store'});const report=await res.json();if(!res.ok)throw Error(report.error);table('interfaces-body',report.interfaces.map(i=>[i.name,i.link,i.phcDevice,i.available?i.hardwareTimestamping?'Supported':'Limited':'Unavailable']),4);value('scan-note','Hardware capabilities only; the active clock interface is not changed.');}catch(e){value('scan-note',e.message||'Scan failed','warn');}finally{btn.disabled=false;}});
$('chart-window').addEventListener('change', () => { historyMinutes = $('chart-window').value === '20' ? 20 : 10; try { localStorage.setItem('velvet-chart-minutes', String(historyMinutes)); } catch {} charts(); });
new ResizeObserver(charts).observe($('ntp-chart')); new ResizeObserver(charts).observe($('phc-chart'));
window.addEventListener('velvet:refresh',refresh);
refresh(); setInterval(refresh, 5000);
