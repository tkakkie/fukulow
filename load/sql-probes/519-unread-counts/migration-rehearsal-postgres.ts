import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { allowedCpus, cpuList, pinned, type CpuSets } from '../../harness-core/cpusets.ts';
import { postgresSettingsArgs } from './final-commands.ts';
import { probeImage } from './frequency-containers.ts';
import type { RehearsalPlan } from './migration-rehearsal-plan.ts';
import { timedSql } from './migration-rehearsal-sql.ts';
import type { Timing } from './migration-rehearsal-report.ts';
import { sharedContainerCpuReadback, standaloneServerArgs } from './standalone-containers.ts';

const owner = 'fukulow';
const database = 'rehearsal';
const dockerTimeout = 30_000;
export const rehearsalImage = probeImage;
export const rehearsalLabel = 'io.fukulow.load=519-migration-rehearsal';

function docker(argv: string[], { timeout = dockerTimeout, signal, input }: {
  timeout?: number; signal?: AbortSignal; input?: string;
} = {}) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile('docker', argv, { timeout, signal, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`docker ${argv[0]}: ${error.killed ? 'command terminated' : error.code} ${stderr.trim().slice(-4000)}`, { cause: error }));
        else resolve(stdout.trim());
      });
    // A failed psql may quit before consuming its script. The child status carries its error.
    child.stdin?.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error);
    });
    child.stdin?.end(input);
  });
}

export function rehearsalPostgres(work: string, plan: RehearsalPlan, cpuSets: CpuSets | undefined, signal: AbortSignal) {
  const name = 'fk519-rehearsal-' + randomUUID();
  const settings = postgresSettingsArgs(false);
  // The access trigger keeps one transaction-scoped advisory lock per Channel.
  // A single 50M seed transaction holds 10,000 of them.
  if (plan.size === '50m') settings.push('-c', 'max_locks_per_transaction=256');
  const shmBytes = (plan.size === 'smoke' ? 64 : 1024) * 1024 * 1024;
  const psql = ['exec', '-i', name, ...pinned(cpuSets?.client, [
    'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', owner, '-d', database,
  ])];

  async function start() {
    signal.throwIfAborted();
    // Let Docker finish creating the named container before handling an interrupt.
    await docker(['run', '--detach', '--rm', '--name', name, '--label', rehearsalLabel, '--network', 'none',
      '--shm-size', String(shmBytes), '-e', `POSTGRES_USER=${owner}`, '-e', `POSTGRES_DB=${database}`,
      '-e', 'POSTGRES_PASSWORD=probe', '-v', `${work}:/work:ro`,
      ...standaloneServerArgs(cpuSets), ...settings], { timeout: 5 * 60_000 });
    const deadline = Date.now() + 90_000;
    for (;;) {
      signal.throwIfAborted();
      try {
        await docker(['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', owner, '-d', database], { signal, timeout: 5_000 });
        break;
      } catch (error) {
        if (Date.now() >= deadline) throw new Error('PostgreSQL did not become ready', { cause: error });
        await delay(1000, undefined, { signal });
      }
    }
    const containerPlacement = cpuSets
      ? sharedContainerCpuReadback(await docker(['inspect', '--format', '{{.Id}} {{.State.Pid}}', name], { signal }), cpuSets)
      : undefined;
    if (cpuSets) {
      const read = (cmd: string[]) => docker(['exec', name, ...cmd], { signal });
      const actual = await Promise.all([
        read(['cat', '/proc/1/status']),
        read(pinned(cpuSets.client, ['cat', '/proc/self/status'])),
      ]);
      if (actual.some((status, i) => cpuList(allowedCpus(status)) !== cpuList(i === 0 ? cpuSets.server : cpuSets.client))) {
        throw new Error('PostgreSQL or psql CPU sets did not take effect');
      }
    }
    return { owner, shmBytes, settings, containerPlacement, imageId: await docker(['inspect', '--format', '{{.Image}}', name], { signal }) };
  }

  async function step(sql: string, timeoutMs: number) {
    const output = await docker(psql, { input: timedSql(sql, timeoutMs), timeout: timeoutMs + dockerTimeout, signal });
    const lines = output.split('\n');
    const timing = JSON.parse(lines.pop() ?? '') as Timing;
    if (![timing.seconds, timing.walBytes, timing.databaseBytes].every(value => Number.isFinite(value) && value >= 0)) {
      throw new Error('invalid timing or size metrics from PostgreSQL');
    }
    return { timing, output: lines.join('\n') };
  }

  async function remove() {
    try {
      await docker(['rm', '-fv', name]);
    } catch (error) {
      const remaining = await docker(['ps', '-aq', '--filter', `name=^/${name}$`]);
      if (remaining) throw error;
    }
  }

  return { start, step, remove };
}
