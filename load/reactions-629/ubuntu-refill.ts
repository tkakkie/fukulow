import { allowedCpus, cpuList } from '../harness-core/cpusets.ts';
import { containerCpuArgs } from '../harness-core/frequency-container-args.ts';
import { sets796 } from '../harness-core/frequency-layout.ts';
import type { Stack } from '../slice5/stack.ts';
import type { Placement } from '../slice5/ubuntu-placement.ts';
import { boundedExec, commandBudget } from './bounded-exec.ts';
import { verifyStackContainer } from './ubuntu-placement.ts';

export const ubuntuWorkloadLabel = { key: 'io.fukulow.load', value: 'reactions-629-ubuntu' };
export const refillSocketVolume = 'replay-socket';
export const refillSocket = '/var/run/postgresql';

// The shell reports its affinity before replacing itself with pgbench.
export const pgbenchPlacementCommand = 'grep "^Cpus_allowed_list:" "/proc/$$/status" >&2 || exit 1; exec pgbench "$@"';

export function pgbenchPlacement(stderr: string) {
  try {
    const cpus = allowedCpus(stderr);
    return { cpus, matches: cpuList(cpus) === cpuList(sets796.client) };
  } catch {
    return { cpus: [], matches: false };
  }
}

export async function startRefillClient(stack: Stack, name: string, save: (entry: Placement) => void, signal: AbortSignal) {
  const budget = commandBudget(signal);
  const call = (...args: string[]) => boundedExec('docker', args, budget);
  const image = await call('inspect', '--format', '{{.Image}}', stack.db);
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Missing PostgreSQL client image ID');
  const volume = `${stack.env.LOAD_PROJECT}_${refillSocketVolume}`;
  // Prevent a typo from creating a second, empty volume during docker run.
  await call('volume', 'inspect', volume);
  const id = await call('run', '-d', '--name', name, '--pull', 'never', '--network', 'none',
    '--label', `${ubuntuWorkloadLabel.key}=${ubuntuWorkloadLabel.value}`, ...containerCpuArgs('client'),
    '--tmpfs', '/var/lib/postgresql',
    '--mount', `type=volume,src=${volume},dst=${refillSocket},readonly`,
    '--entrypoint', 'sleep', image, 'infinity');
  verifyStackContainer(id, 'client', save);
  await call('exec', id, 'test', '-S', refillSocket + '/.s.PGSQL.5432');
  return id;
}
