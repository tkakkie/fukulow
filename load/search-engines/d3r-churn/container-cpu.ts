import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { CpuSample } from '../../search-m1-results.ts';

const exec = promisify(execFile);

export function sampleContainerCpu(app: string, db: string, samples: CpuSample[]) {
  let sampling: Promise<void> | undefined;
  let stopped = false;
  const sample = () => {
    if (sampling) return;
    sampling = exec('docker', ['stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}', app, db],
      {timeout: 5_000, killSignal: 'SIGKILL'}).then(({stdout}) => {
      const rows = stdout.split('\n').map(row => row.split('|'));
      const cpu = (name: string) => Number.parseFloat(rows.find(([container]) => container === name)?.[1] ?? '');
      const appCpu = cpu(app);
      const dbCpu = cpu(db);
      if (!stopped && Number.isFinite(appCpu) && Number.isFinite(dbCpu)) samples.push({at: Date.now(), appCpu, dbCpu});
    }).catch(() => { /* The collector already reports missing CPU evidence. */ })
      .finally(() => { sampling = undefined; });
  };
  sample();
  const timer = setInterval(sample, 1000);
  return async () => {
    stopped = true;
    clearInterval(timer);
    await sampling;
  };
}
