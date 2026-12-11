import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startupHostGuard } from '../../web/scripts/first-paint-startup-host.ts';
import { freeBytes, headroom } from '../harness-core/host.ts';
import { hostRecord, linuxViolations } from '../harness-core/host-record.ts';
import { ubuntuClaim } from '../reactions-629/ubuntu-claim.ts';
import { commandBudget } from '../reactions-629/bounded-exec.ts';
import { dockerPinnedUbuntu, readDockerBoundary, verifyDockerSocket } from '../reactions-629/ubuntu-docker.ts';
import { command } from './process.ts';

export const cooldown = { maxTctlC: 50, maxWaitSeconds: 1200 };
export const diskGiB = 30;
export const requireHost = { boost: '0', policyBoost: '0', platformProfile: 'performance' };

export async function host(workloadLabel: string, projects: Set<string>, out: string, signal: AbortSignal, record: (data: object) => void) {
  const claim = ubuntuClaim();
  const lock = readFileSync(claim.marker, 'utf8');
  const gate = process.env.FUKULOW_LAUNCH_GATE_LOG;
  if (!gate) throw new Error('The #796 launcher gate is required');
  const receipt = (name: string) => JSON.parse(readFileSync(join(dirname(gate), `${claim.job}-${name}.json`), 'utf8'));
  const cooling = receipt('cooldown'), launch = receipt('launch-check');
  if (cooling.launchSession !== claim.session || launch.launchSession !== claim.session || cooling.ok !== true || cooling.maxTctlC !== cooldown.maxTctlC ||
      cooling.maxWaitSeconds !== cooldown.maxWaitSeconds || launch.ok !== true ||
      launch.maxTctlC !== cooldown.maxTctlC || !Number.isFinite(launch.tctlC) || launch.tctlC > cooldown.maxTctlC) {
    throw new Error('Missing or failed launcher cooldown evidence');
  }
  const { socket, info } = await readDockerBoundary(commandBudget(signal));
  if (!dockerPinnedUbuntu(info, info)) throw new Error('Expected local #796 Ubuntu Docker');
  const disk = command('docker', ['info', '--format', '{{.DockerRootDir}}']).trim();
  const disks = [out, disk].map(path => ({ path, ...headroom(freeBytes(command('df', ['-Pk', path])), diskGiB * 1024 ** 3) }));
  if (disks.some(path => !path.ok)) throw new Error('Insufficient disk space');
  const probe = await startupHostGuard('linux', { workloadLabel, projects: () => [...projects] });
  const guard = () => {
    signal.throwIfAborted();
    if (readFileSync(claim.marker, 'utf8') !== lock) throw new Error('HOST-BUSY ownership changed');
    verifyDockerSocket(socket);
    const failures = probe.failures(projects.size !== 0);
    if (failures.length) throw new Error(failures.join('; '));
  };
  const snapshot = () => {
    guard();
    const snapshot = hostRecord(out);
    const violations = linuxViolations(snapshot);
    if (violations.length) throw new Error(violations.join('; '));
    record({ host: snapshot });
  };
  record({ claim, cooling, launch, disks, docker: info });
  return { guard, snapshot, claim, lock };
}
