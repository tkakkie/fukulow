import { closeSync, openSync, readSync, renameSync, writeFileSync, createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { bounded, type Runtime } from '../diag-621/c3-runtime.ts';
import { containerCpuArgs } from '../harness-core/frequency-container-args.ts';
import { plan } from '../move/plan.ts';
import { seconds, type Cell } from './plan.ts';
import { dropPoints, ledger } from './traffic.ts';

export const readRates = { channels: plan(false).channelRate * seconds.window, reader: plan(false).readerRate * seconds.window };

export function client(runtime: Runtime, o: { app: string; cell: Cell; root: string; dir: string; fixture: string;
  network: string; name: string; labels: string[]; image: string; verify: () => void; signal: AbortSignal }) {
  const stdout = resolve(o.dir, 'k6.log'), state = resolve(o.dir, 'gate');
  const ledgerRows = ledger();
  let offset = 0, partial = '';
  function refresh() {
    if (!existsSync(stdout)) return ledgerRows;
    const fd = openSync(stdout, 'r'), buffer = Buffer.alloc(65536);
    try {
      let n: number;
      while ((n = readSync(fd, buffer, 0, buffer.length, offset)) > 0) {
        offset += n;
        partial += buffer.toString('utf8', 0, n);
        const lines = partial.split('\n');
        partial = lines.pop()!;
        for (const line of lines) ledgerRows.log(line.trim());
      }
    } finally { closeSync(fd); }
    return ledgerRows;
  }

  function gate(sendStart = 0, sendEnd = 0, readEnd = 0, stop = 0) {
    writeFileSync(state + '.next', `${sendStart} ${sendEnd} ${readEnd} ${stop}\n`, { mode: 0o600 });
    renameSync(state + '.next', state);
  }
  gate();
  const task = runtime.task(['run', '--pull=never', '--name', o.name, ...o.labels, ...containerCpuArgs('client'),
    '--network', o.network, '--user', `${process.getuid!()}:${process.getgid!()}`,
    '-v', `${o.dir}:/control`, '-v', `${o.root}:/source:ro`, '-v', `${o.fixture}:/fixture:ro`,
    '-e', `BASE_URL=${o.app}`, '-e', 'REQUEST_TIMEOUT_SECONDS=10', '-e', `TOPIC_CELL=${JSON.stringify(o.cell)}`,
    o.image, 'run', '--quiet', '--no-color', '--log-output=stdout', '--log-format=raw', '--no-usage-report',
    '--out', 'json=/control/k6-points.ndjson', '/source/load/topic-send/workload-k6.ts'], stdout);

  return {
    gate, refresh, task,
    async ready() {
      let exit: number | null | undefined;
      void task.done.then(code => { exit = code; });
      await runtime.wait('k6 readiness', () => {
        if (exit !== undefined) throw new Error(`k6 exited before readiness (${exit})`);
        return refresh().ready;
      }, 60_000);
      o.verify();
    },
    async finish(start: number, end: number) {
      gate(0, 0, 0, 1);
      const exit = await bounded(task.done, 20_000, o.signal, 'k6 did not exit after drain');
      const evidence = refresh();
      if (exit !== 108 || !evidence.complete || !evidence.summary || evidence.failure || partial.trim())
        throw new Error(`k6 completion or summary unconfirmed (exit ${exit})`);
      const raw = evidence.summary as { metrics?: Record<string, { values?: { count?: number } }> };
      if (raw.metrics?.http_reqs?.values?.count !== evidence.completed) throw new Error('k6 request ledger does not reconcile with summary');
      const drops = [];
      for await (const line of createInterface({ input: createReadStream(resolve(o.dir, 'k6-points.ndjson')) }))
        drops.push(...dropPoints([line]));
      if ((raw.metrics?.dropped_iterations?.values?.count ?? 0) !== drops.reduce((sum, row) => sum + row.count, 0))
        throw new Error('k6 dropped-iteration stream does not reconcile with summary');
      return { lanes: evidence.measure(start, end, readRates, o.cell.rate, drops), summary: evidence.summary, vuCeiling: evidence.ceiling };
    },
  };
}
