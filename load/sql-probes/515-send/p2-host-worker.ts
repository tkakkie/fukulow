import { appendFileSync, readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { diskDeltas, ioWait, parseDiskstats, procCpu } from './p2-proc.ts';

function snapshot() {
  return { at: new Date().toISOString(), monoMs: performance.now(), cpu: procCpu(),
    disk: parseDiskstats(readFileSync('/proc/diskstats', 'utf8')) };
}

if (parentPort) {
  const port = parentPort;
  let before = snapshot();
  if (!Object.keys(before.disk).length) throw new Error('/proc/diskstats has no readable devices');
  const timer = setInterval(() => {
    const after = snapshot();
    appendFileSync(workerData.file, JSON.stringify({
      from: before.at, at: after.at, elapsedMs: after.monoMs - before.monoMs,
      serverIoWait: ioWait(before.cpu, after.cpu), devices: diskDeltas(before.disk, after.disk),
    }) + '\n');
    before = after;
  }, 1000);
  port.once('message', () => { clearInterval(timer); port.close(); });
  port.postMessage({ at: before.at });
}
