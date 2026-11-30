import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { loadavg } from 'node:os';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

export const macHostDescription = 'Host: Mac (Docker Desktop VM, no CPU pinning)';
export const macRunLabel = 'io.fukulow.receipt-reclaim.run';

export function macRunId(platform: string, cpuSets: string | undefined, image: string, env: NodeJS.ProcessEnv) {
  if (platform !== 'darwin') throw new Error('--host mac requires macOS');
  if (cpuSets !== undefined) throw new Error('--host mac does not accept --cpu-sets');
  if (!/^(?:[^@\s]+@)?sha256:[0-9a-f]{64}$/.test(image))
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

export function watchMacStarts(runLabel: string, since: string) {
  const child = spawn('docker', ['events', '--since', since,
    '--filter', 'type=container', '--filter', 'event=start', '--format', '{{json .}}'],
  { stdio: ['ignore', 'pipe', 'ignore'] });
  const started = new Set<string>();
  const violations = new Set<string>();
  let stopping = false;
  const closed = new Promise<void>(resolve => {
    child.once('close', (code, signal) => {
      if (!stopping || signal !== 'SIGKILL')
        violations.add(`Docker event watcher exited before stop (${signal ?? code})`);
      resolve();
    });
  });
  const recordError = (error: Error) => violations.add(`Docker event watcher failed: ${error.message}`);
  child.on('error', recordError);
  createInterface({ input: child.stdout }).on('error', recordError).on('line', line => {
    try {
      const event = JSON.parse(line);
      if (event?.Type === 'container' && event.Action === 'start' && event.Actor?.Attributes?.[macRunLabel] !== runLabel)
        started.add(event.Actor?.ID ?? 'unknown container');
    } catch {
      violations.add('Docker event watcher received invalid JSON');
    }
  });
  return {
    async stop() {
      stopping = child.kill('SIGKILL');
      // Wait for the pipe to drain before reading events from the end of postflight.
      await closed;
      return { started: [...started], violations: [...violations] };
    },
  };
}

export async function recordMacHost(runLabel: string, watcher?: ReturnType<typeof watchMacStarts>, docker = dockerCommand) {
  const info = () => JSON.parse(docker(['info', '--format',
    '{"cpus":{{.NCPU}},"memoryBytes":{{.MemTotal}},"at":{{json .SystemTime}},' +
    '"serverVersion":{{json .ServerVersion}},"operatingSystem":{{json .OperatingSystem}},"architecture":{{json .Architecture}}}'])) as {
      cpus: number; memoryBytes: number; at: string; serverVersion: string; operatingSystem: string; architecture: string;
    };
  let running: string[];
  let snapshot: ReturnType<typeof info>;
  let events = { started: [] as string[], violations: [] as string[] };
  try {
    // Use the Docker VM clock and bracket the ps snapshots.
    const before = watcher ? undefined : info();
    const rows = docker(['ps', '--no-trunc', '--format', `{{.ID}}\t{{.Label "${macRunLabel}"}}`]);
    running = rows.trimEnd().split('\n').filter(Boolean).flatMap(row => {
      const [id, label] = row.split('\t');
      return label === runLabel ? [] : [id];
    });
    snapshot = before ?? info();
  } finally {
    if (watcher) events = await watcher.stop();
  }
  const { at, ...dockerInfo } = snapshot;
  const { started, violations } = events;
  const ids = [...new Set([...running, ...started])];
  if (ids.length) violations.unshift(`Foreign Docker containers: ${ids.join(', ')}`);
  return {
    at, platform: 'darwin', docker: dockerInfo, loadAverage: loadavg(),
    runningForeignContainers: running, startedForeignContainers: started,
    violations,
  };
}
