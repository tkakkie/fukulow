import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parseCpuSets } from '../harness-core/cpusets.ts';
import { cpus796, matches796 } from '../harness-core/frequency-layout.ts';
import { modeOf } from '../harness-core/stages.ts';
import { parseHostBusy } from '../launcher/host-busy.ts';

const labelKey = 'io.fukulow.load', labelValue = 'slice5-ubuntu';
export const workloadLabel = { [labelKey]: labelValue };
export const workloadLabelValue = `${labelKey}=${labelValue}`;
export const workloadLabelArgs = ['--label', workloadLabelValue];

export function ubuntuCpuSets(raw: string | undefined, logicalCpus = cpus796.length) {
  if (!raw) throw new Error('Ubuntu requires --cpu-sets with server, client and housekeeping');
  const sets = parseCpuSets(raw, logicalCpus);
  if (!sets.housekeeping) throw new Error('Ubuntu --cpu-sets requires housekeeping');
  if (!matches796(sets)) throw new Error('--cpu-sets differs from the registered #796 layout');
  return { ...sets, housekeeping: sets.housekeeping };
}

export function ubuntuMode(args: string[]) {
  return modeOf({ smoke: args.includes('--smoke'), rehearsal: args.includes('--rehearsal'), recorded: args.includes('--recorded') });
}

export function launcherClaim(env: NodeJS.ProcessEnv, read = (path: string) => readFileSync(path, 'utf8')) {
  const { FUKULOW_LAUNCH_JOB: job, FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_SESSION: session } = env;
  if (job && marker && isAbsolute(marker) && session) {
    const claim = parseHostBusy(read(marker));
    if (claim?.session === session && claim.jobs.includes(job)) return { job, marker, session };
  }
  throw new Error('Recorded runs require a held launcher claim (FUKULOW_LAUNCH_JOB, FUKULOW_HOST_BUSY and FUKULOW_LAUNCH_SESSION)');
}

export function launcherArtifacts(claim: ReturnType<typeof launcherClaim>, dir: string) {
  const path = (kind: string) => resolve(dir, `${claim.job}-${kind}`);
  return {
    ...claim, hostBefore: path('host-before.json'), hostAfter: path('host-after.json'),
    cooldown: path('cooldown.json'), launchCheck: path('launch-check.json'), thermalPath: path('thermal.jsonl'), clockEvents: path('clock-events.json'),
    sessionPath: resolve(dir, 'session.json'),
  };
}

export type LauncherArtifacts = ReturnType<typeof launcherArtifacts>;
