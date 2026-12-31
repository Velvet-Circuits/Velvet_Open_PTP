// Local, one-shot management reader. It has no listener and only issues GETs.
import { writeFile, rename, rm } from 'node:fs/promises';
import { collectManagementStatus, settingsFromEnv } from './monitor.mjs';

const dest = '/run/velvet-open-ptp-status/latest.json';
const temp = `${dest}.${process.pid}.tmp`;
const report = await collectManagementStatus(settingsFromEnv());
try {
  await writeFile(temp, JSON.stringify(report), { mode: 0o644, flag: 'wx' });
  await rename(temp, dest);
} finally {
  await rm(temp, { force: true });
}
