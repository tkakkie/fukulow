// Effective CPU placement for #668 on the #796 Ubuntu host.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pinned } from './harness-core/cpusets.ts';
import { measurementSlice, sets796 } from './harness-core/frequency-layout.ts';
import { checkPlacement, type Placement, type Role } from './harness-core/frequency-process-placement.ts';
import { SetupAbort } from './revocation-holds-setup.ts';
export { checkPlacement } from './harness-core/frequency-process-placement.ts';
export { postgresServerContainer as postgresContainer } from './harness-core/frequency-container-args.ts';

const readFile = (file: string) => readFileSync(file, 'utf8');

export function placementEnabled(platform: string, mode: 'preflight' | 'rehearsal' | 'overhead' | 'formal') {
  if (platform === 'linux') return true;
  if (platform === 'darwin' && mode !== 'formal') return false; // Local rehearsal needs its own preflight.
  throw new Error(`#668 ${mode} requires Linux #796 CPU placement`);
}

export function recordPlacement(dir: string, enabled: boolean, read = readFile) {
  const placement: Partial<Record<Role, Placement | { error: string }>> = {};
  const save = () => writeFileSync(resolve(dir, 'environment.json'), JSON.stringify({ linuxPlacement: enabled, placement }, null, 2));
  save();
  return (role: Role, pid: () => number | undefined) => {
    if (!enabled) return;
    try { placement[role] = checkPlacement(role, pid(), read); }
    catch (error) {
      const message = (error as Error).message;
      placement[role] = { error: message };
      throw new SetupAbort(`CPU placement: ${message}`);
    } finally { save(); }
  };
}

export const clientScope = (pid: number | '$$') => ['systemd-run', '--scope', '--quiet', '--collect', '--no-ask-password',
  `--slice=${measurementSlice}`, `--unit=fukulow668-client-${pid}.scope`, '--', ...pinned(sets796.client, [])];
export const serverPrefix = () => pinned(sets796.server, []);

export const postgresPid = (name: string) =>
  Number(execFileSync('docker', ['inspect', '--format', '{{.State.Pid}}', name], { encoding: 'utf8' }).trim());
