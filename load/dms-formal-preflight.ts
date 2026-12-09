import type { HostState } from './dms-formal-host.ts';
import { scaledLoad } from './dms-formal-local.ts';
import { localHostIdentity, localPlatform, macRelative, ubuntuMachine, ubuntuRelative } from './dms-formal-platform.ts';
import { requireHeadroom, GiB } from './dms-formal-storage.ts';
import { nativeDockerEndpoint, requireNativeDocker, requireUbuntuLimits, ubuntuWorkerFacts, type HostCommand } from './dms-formal-ubuntu.ts';
import { ubuntuCpuLayout } from './dms-formal-placement.ts';
import { requireUbuntuJournal } from './dms-formal-host-records.ts';

// Preserve the diagnostic label in the worker artifacts, including on a failed seed.
export const preflightMarks = (s: Pick<HostState,'label'|'seedDiagnostic'|'seedRehearsal'|'ubuntuMachine'>) =>
  ({ label:s.label ?? (s.ubuntuMachine ? ubuntuRelative : s.seedDiagnostic ? 'DIAGNOSTIC' : macRelative), ...(s.seedRehearsal ? {rehearsal:true as const} : {}) });

type LocalState = Pick<HostState, 'ubuntuMachine'|'label'|'seedDiagnostic'|'seedRehearsal'|'overhead'|'limits'|'loadScale'|'nodeVersion'|'postgres'|'k6'|'caddy'|'mode'>;
type IO = {
  platform?: NodeJS.Platform; command: HostCommand; docker: (args: string[]) => Promise<string>;
  headroom?: typeof requireHeadroom; machine?: typeof ubuntuMachine; facts?: typeof ubuntuWorkerFacts;
  readCpuLayout?: typeof ubuntuCpuLayout; env?: NodeJS.ProcessEnv;
};

export async function localPreflight(s: LocalState, root: string, info: Record<string, unknown>,
  {platform, command, docker, headroom = requireHeadroom, machine = ubuntuMachine, facts = ubuntuWorkerFacts, readCpuLayout = ubuntuCpuLayout, env}: IO) {
  const selected = localPlatform(platform);
  headroom(root, 2 * GiB);
  const node = await command('node', ['--version']);
  if(node !== `v${s.nodeVersion}` || !info.CgroupVersion) throw new Error('Pinned Node and Docker resource enforcement required');
  let native;
  if (selected === 'linux') {
    await nativeDockerEndpoint(command, env);
    if (!s.ubuntuMachine || s.ubuntuMachine !== machine()) throw new Error('Local worker host mismatch');
    requireNativeDocker(info);
    const cpuLayout = readCpuLayout();
    const journal = s.overhead || s.seedDiagnostic ? await requireUbuntuJournal(command) : undefined;
    const capacity = requireUbuntuLimits(info, s.limits, s.seedDiagnostic ? 0 : s.mode === 'smoke' ? 2 : 11);
    native = {...await facts(command), cpuLayout, capacity, ...(journal ? {journal} : {})};
  }
  for (const pin of [s.postgres, s.k6, s.caddy]) await docker(['image', 'inspect', pin]);
  const report = s.seedDiagnostic
    ? { CgroupVersion:info.CgroupVersion, NCPU:info.NCPU, MemTotal:info.MemTotal, Driver:info.Driver, ServerVersion:info.ServerVersion }
    : info;
  return {...localHostIdentity(selected, s.ubuntuMachine), docker:report, node, ...preflightMarks(s), limits:s.limits,
    load:scaledLoad(s.loadScale), ...(native ? {native} : {})};
}
