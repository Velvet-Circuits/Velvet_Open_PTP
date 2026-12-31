// Ingests the existing native CSV and diagnostic stream without changing ptpd.
export const MAX_POINTS = 600;
export const MAX_LINES = 300;
const states = new Set(['init','flt','dsbl','lstn','pass','uncl','slv','mst','pmst']);
const kv = line => Object.fromEntries([...line.matchAll(/([a-zA-Z0-9_]+)=([^\s;]+)/g)].map(([,k,v]) => [k, /^-?\d+(?:\.\d+)?$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : v]));

export class Telemetry {
  constructor(clock = () => performance.now()) { this.clock = clock; this.reset(); }
  reset() { this.state = null; this.master = null; this.sample = null; this.history = []; this.lines = []; this.rx = null; this.timestamp = null; this.caps = []; this.lastReceive = null; this.recoveryCount = 0; this.rejectedDelayCount = 0; this.startedAt = this.clock(); }
  ingest(line) {
    line = line.replace(/^\uFEFF/, '').trimEnd();
    if (!line) return;
    line = line.slice(0, 16384);
    this.lines.push(line); if (this.lines.length > MAX_LINES) this.lines.shift();
    if (line.includes('RXDIAG ')) { this.rx = kv(line.slice(line.indexOf('RXDIAG ')+7)); return; }
    if (line.includes('TSCLOCK ')) { this.timestamp = kv(line.slice(line.indexOf('TSCLOCK ')+8)); return; }
    if (line.includes('TSCAP ')) { this.caps.push(line.slice(line.indexOf('TSCAP '))); if (this.caps.length > 12) this.caps.shift(); return; }
    if (/reopening PTP sockets|reopening sockets|initialization failed; retrying/i.test(line)) this.recoveryCount++;
    if (/updateDelay rejected/i.test(line)) this.rejectedDelayCount++;
    const p = line.split(',').map(s=>s.trim());
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}:\d{1,9}$/.test(p[0]) || !states.has(p[1])) return;
    if (p[1] !== this.state || (p[2] && p[2] !== this.master)) this.sample = null;
    this.state = p[1]; this.lastReceive = this.clock();
    if (p[1] !== 'slv') { this.master = null; this.sample = null; return; }
    this.master = /^[a-f0-9]{16}\/[a-f0-9]{2,4}$/i.test(p[2] || '') ? p[2] : null;
    if (p.length !== 8 || !p.slice(3).every(s => /^-?\d+(?:\.\d+)?$/.test(s))) return;
    const [delay,offset,sm,ms,drift] = p.slice(3).map(Number);
    if (![delay,offset,sm,ms,drift].every(Number.isFinite)) return;
    // At initialization or invalid E2E delay the engine can emit zeros; never label those a lock.
    const valid = this.master !== null && delay > 0 && delay < 1 && Math.abs(offset) < 1;
    this.sample = { timestamp:p[0], delayUs:delay*1e6, offsetUs:offset*1e6, slaveToMasterUs:sm*1e6, masterToSlaveUs:ms*1e6, driftPpm:drift/1000, valid, ageMs:0, received:this.clock() };
    this.history.push({ elapsedMs:Math.round(this.clock()-this.startedAt), offsetUs:valid?this.sample.offsetUs:null, delayUs:valid?this.sample.delayUs:null, driftPpm:this.sample.driftPpm });
    if (this.history.length > MAX_POINTS) this.history.shift();
  }
  snapshot({running=false,adjustClock=false} = {}) {
    const age = this.lastReceive === null ? null : Math.max(0, Math.round(this.clock()-this.lastReceive));
    const fresh = running && age !== null && age <= 5000;
    const sample = this.sample ? {...this.sample, ageMs:Math.max(0,Math.round(this.clock()-this.sample.received))} : null;
    if (sample) delete sample.received;
    return {state:this.state, master:this.master, ageMs:age, fresh, sample, history:this.history, rx:this.rx, timestamp:this.timestamp, caps:this.caps, recoveryCount:this.recoveryCount, rejectedDelayCount:this.rejectedDelayCount, lines:this.lines,
      quality:!running?'STOPPED':!fresh?'WAITING / STALE':this.state!=='slv'?'LISTENING':!sample?.valid||sample.ageMs>5000?'ACQUIRING':adjustClock?'DISCIPLINING':'MONITORING'};
  }
}
