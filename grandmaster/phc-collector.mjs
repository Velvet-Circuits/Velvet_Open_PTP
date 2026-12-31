// Isolated journal reader. It publishes only parsed numeric PHC servo measurements.
import { execFile } from 'node:child_process';
import { writeFile, rename } from 'node:fs/promises';
import { parsePhcWindow } from './monitor.mjs';

const dest = '/run/velvet-open-ptp-phc/latest.json';
const report = await new Promise(resolve => execFile('/usr/bin/journalctl', ['--since=-2min', '--no-pager', '--output=short-iso-precise', '--lines=200', '_COMM=phc2sys', '+', '_SYSTEMD_UNIT=velvet-ptp-grandmaster.service'], { env: { ...process.env, LANG: 'C', LC_ALL: 'C' }, timeout: 5000, maxBuffer: 128 * 1024, encoding: 'utf8' }, (error, stdout) => resolve({ generatedAt: new Date().toISOString(), samples: error ? [] : parsePhcWindow(stdout) })));
await writeFile(`${dest}.tmp`, JSON.stringify(report), { mode: 0o644 });
await rename(`${dest}.tmp`, dest);
