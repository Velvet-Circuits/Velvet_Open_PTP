import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { settingsFromEnv, collect } from './monitor.mjs';

const VERSION = '0.1.2';
const publicDir = new URL('./public/', import.meta.url);
const ASSETS = new Map([['/', ['index.html', 'text/html; charset=utf-8']], ['/style.css', ['style.css', 'text/css; charset=utf-8']], ['/app.js', ['app.js', 'text/javascript; charset=utf-8']]]);

export function createMonitorServer({ settings = settingsFromEnv(), collectFn = collect, intervalMs = 10000, maxHistory = 360 } = {}) {
  let latest = null, history = [], collecting = false, closed = false, timer = null, lastFailure = null;
  async function poll() {
    if (collecting || closed) return;
    collecting = true;
    try {
      latest = await collectFn(settings);
      lastFailure = null;
      // Do not duplicate the same phc2sys sample as a new measurement.
      const lastPhcTime = history.slice().reverse().find(x => x.phcSampledAt)?.phcSampledAt;
      const phc = latest.phc?.sampledAt && latest.phc.sampledAt !== lastPhcTime ? latest.phc : null;
      history.push({ timestamp: latest.timestamp, ntpLastOffsetUs: latest.ntp?.available && latest.ntp?.synchronized && Number.isFinite(latest.ntp.lastOffsetSec) ? latest.ntp.lastOffsetSec * 1e6 : null, phcOffsetNs: phc?.offsetNs ?? null, phcRmsNs: phc?.rmsNs ?? null, phcMaxNs: phc?.maxNs ?? null, phcSampledAt: phc?.sampledAt ?? null });
      if (history.length > maxHistory) history = history.slice(-maxHistory);
    } catch (e) { lastFailure = String(e.message || e).slice(0, 300); }
    finally { collecting = false; if (!closed) timer = setTimeout(poll, intervalMs); }
  }
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" };
  const server = http.createServer(async (req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { ...headers, 'Content-Type': type }); res.end(req.method === 'HEAD' ? undefined : body); };
    const json = (code, value) => send(code, 'application/json; charset=utf-8', JSON.stringify(value));
    if (!['GET', 'HEAD'].includes(req.method)) { res.setHeader('Allow', 'GET, HEAD'); return json(405, { error: 'Read-only API' }); }
    let path;
    try { path = new URL(req.url, 'http://localhost').pathname; } catch { return json(400, { error: 'Malformed request' }); }
    if (path === '/api/status') return json(latest ? 200 : 503, { version: VERSION, mode: 'read-only', collecting, lastFailure, intervalMs, snapshot: latest });
    if (path === '/api/history') return json(200, { points: history });
    if (path === '/api/health') return json(latest && !lastFailure ? 200 : 503, { version: VERSION, ready: Boolean(latest && !lastFailure), lastSample: latest?.timestamp ?? null });
    const asset = ASSETS.get(path);
    if (!asset) return json(404, { error: 'Not found' });
    try { return send(200, asset[1], await readFile(new URL(asset[0], publicDir))); }
    catch { return json(500, { error: 'Asset unavailable' }); }
  });
  server.on('listening', poll);
  server.on('close', () => { closed = true; clearTimeout(timer); });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const host = process.env.VELVET_LISTEN_HOST || '127.0.0.1';
  const port = Number(process.env.VELVET_LISTEN_PORT || 8788);
  const intervalMs = Number(process.env.VELVET_POLL_MS || 10000);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !Number.isInteger(intervalMs) || intervalMs < 5000 || intervalMs > 300000) throw Error('Invalid listen port or poll interval');
  const server = createMonitorServer({ intervalMs });
  server.listen(port, host, () => console.log(`Velvet Open PTP Grandmaster ${VERSION} listening on http://${host}:${port} (read-only)`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
}
