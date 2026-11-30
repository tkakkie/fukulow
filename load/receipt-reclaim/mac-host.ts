import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { loadavg } from 'node:os';
import { isAbsolute } from 'node:path';

export const macHostDescription = 'Host: Mac (Docker Desktop VM, no CPU pinning)';
export const macRunLabel = 'io.fukulow.receipt-reclaim.run';

export function macRunId(platform: string, cpuSets: string | undefined, image: string, env: NodeJS.ProcessEnv) {
  if (platform !== 'darwin') throw new Error('--host mac requires macOS');
  if (cpuSets !== undefined) throw new Error('--host mac does not accept --cpu-sets');
  if (!/^(?:[^@\s]+@)?sha256:[0-9a-fA-F]{64}$/.test(image))
    throw new Error('--host mac requires an image pinned by repository digest or local image ID');
  const { FUKULOW_HOST_BUSY: marker, FUKULOW_RUN_ID: runId } = env;
  if (!marker || !isAbsolute(marker) || !runId?.trim())
    throw new Error('--host mac requires an absolute FUKULOW_HOST_BUSY marker path and a non-empty FUKULOW_RUN_ID');
  let claim: string;
  try {
    if (!statSync(marker).isFile()) throw new Error('Marker is not a file');
    claim = readFileSync(marker, 'utf8');
  } catch {
    throw new Error('--host mac requires an existing, readable FUKULOW_HOST_BUSY marker file');
  }
  if (!claim.includes(runId)) throw new Error('FUKULOW_HOST_BUSY marker does not contain FUKULOW_RUN_ID');
  return runId;
}

const dockerCommand = (args: string[]) => execFileSync('docker', args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, killSignal: 'SIGKILL',
});

export function recordMacHost(runLabel: string, since?: string, docker = dockerCommand) {
  const info = () => JSON.parse(docker(['info', '--format',
    '{"cpus":{{.NCPU}},"memoryBytes":{{.MemTotal}},"at":{{json .SystemTime}}}'])) as {
      cpus: number; memoryBytes: number; at: string;
    };
  // Use the Docker VM clock. Bracket the ps snapshots so a start between probes is visible.
  const lines = (output: string) => output.trimEnd().split('\n').filter(Boolean);
  const foreign = (rows: string[]) => rows.flatMap(row => {
    const [id, label] = row.split('\t');
    return label === runLabel ? [] : [id];
  });
  const before = since === undefined ? info() : undefined;
  const running = foreign(lines(docker(['ps', '--no-trunc', '--format', `{{.ID}}\t{{.Label "${macRunLabel}"}}`])));
  const { at, cpus, memoryBytes } = before ?? info();
  // Read all event types so an exhausted daemon history cannot hide a foreign start.
  const events = since === undefined ? [] : lines(docker(['events', '--since', since, '--until', at,
    '--format', `{{.Type}}\t{{.Action}}\t{{.Actor.ID}}\t{{index .Actor.Attributes "${macRunLabel}"}}`]));
  const prefix = 'container\tstart\t';
  const started = foreign(events.filter(row => row.startsWith(prefix)).map(row => row.slice(prefix.length)));
  const ids = [...new Set([...running, ...started])];
  const violations = ids.length ? [`Foreign Docker containers: ${ids.join(', ')}`] : [];
  if (events.length >= 256) violations.push('Docker event history reached its 256-event retention limit');
  return {
    at, platform: 'darwin', docker: { cpus, memoryBytes }, loadAverage: loadavg(),
    runningForeignContainers: running, startedForeignContainers: started,
    violations,
  };
}
