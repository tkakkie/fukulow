import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readCpuPolicy } from '../../harness-core/cpu-policy.ts';
import { cpus796, sets796 } from '../../harness-core/frequency-layout.ts';
import { hostRecord, linuxViolations, requirementViolations } from '../../harness-core/host-record.ts';
import { formatHostBusy } from '../../launcher/host-busy.ts';
import { workers } from '../../launcher/launcher.ts';
import { command, docker } from '../../slice5/stack.ts';
import type { Artifacts } from '../519-unread-counts/counts-explain-bench.ts';
import { reviewedFloorsUrl } from '../519-unread-counts/frequency-approval.ts';
import { calibrate, timedCounters } from '../519-unread-counts/frequency-collector.ts';
import { counterWork, referenceRates, reportWork, same, validatePolicy } from '../519-unread-counts/frequency-evidence.ts';
import { hostAffinityProblems, readHostAffinity } from '../519-unread-counts/frequency-host-affinity.ts';
import type { Floors } from '../519-unread-counts/frequency-judge.ts';
import { requireMeasurementSlice } from '../519-unread-counts/standalone-containers.ts';
import { frequencyChecks } from './frequency.ts';

export type Measure = <T>(label: string, work: () => Promise<T>) => Promise<T>;
export const unmeasured: Measure = (_label, work) => work();

export function idleWorkers() {
  const found = workers(command('ps', ['-eo', 'pid=,args=']), process.pid);
  if (found.length) throw new Error('Other measurement workers are active');
}

export function idleContainers() {
  if (docker('ps', '-q')) throw new Error('Other Docker containers are running');
}

export function claimHost(runsDir: string, session: string, label = 'channel-list', probe = '1579-channel-list') {
  const file = join(runsDir, 'HOST-BUSY');
  const marker = formatHostBusy(label, [probe], new Date(), session);
  writeFileSync(file, marker, { flag: 'wx', mode: 0o600 });
  const verify = () => {
    if (readFileSync(file, 'utf8') !== marker) throw new Error('HOST-BUSY was replaced');
  };
  return { verify, release: () => {
    verify();
    rmSync(file);
  } };
}

export async function ubuntuHost(dir: string, session: string, helper: string, artifacts: Artifacts, signal: AbortSignal) {
  const osRelease = readFileSync('/etc/os-release', 'utf8');
  if (!/^ID="?ubuntu"?$/m.test(osRelease)) throw new Error('Expected the Ubuntu measurement host');
  artifacts.text('os-release', osRelease);
  requireMeasurementSlice(sets796);
  const snapshot = (phase: string, boot?: string) => {
    const host = hostRecord(dir), affinity = readHostAffinity(session), policy = readCpuPolicy(cpus796);
    artifacts.json('host-' + phase + '.json', { host, affinity, policy });
    const problems = [...linuxViolations(host), ...requirementViolations(host, { boost: '0', policyBoost: '0', platformProfile: 'performance' }),
      ...hostAffinityProblems(affinity, session, boot ?? policy.bootId)];
    if (problems.length) throw new Error(problems.join(', '));
    return policy;
  };
  const before = snapshot('before');
  const { floors } = JSON.parse(readFileSync(reviewedFloorsUrl, 'utf8')) as { floors: Floors };
  const frequency = frequencyChecks(floors);
  artifacts.json('frequency-floors.json', floors);
  const calibration = await calibrate(helper, signal);
  artifacts.json('frequency-calibration.json', calibration);
  const rates = referenceRates(calibration);
  validatePolicy(before, calibration.identity);
  let order = 0;
  let completed = 0;
  return {
    measure(artifacts: Artifacts): Measure {
      return async (label, work) => {
        const interval = ++order;
        // The installed helper supports six block numbers. Give each interval its own session.
        const windowSession = session + '-' + interval;
        const result = await timedCounters(helper, windowSession, 1, false, signal, work);
        artifacts.json('frequency-' + label + '.json', { interval, counters: result.counters, window: result.measuredWindow });
        const { work: cpuWork } = counterWork(result.counters, 1, result.measuredWindow.monoMs, windowSession, calibration.identity, before, rates, false);
        const checks = frequency.check(label, cpuWork);
        artifacts.json('frequency-' + label + '-cpus.json', { cpus: cpuWork.map(reportWork), ...checks });
        completed++;
        return result.output;
      };
    },
    finish() {
      const after = snapshot('after', before.bootId);
      if (!same(before, after)) throw new Error('#796 frequency policy changed during the run');
      if (completed !== order) throw new Error('#796 frequency evidence is incomplete');
      return frequency.valid();
    },
  };
}

export function cleanup(project: string) {
  const filter = ['--filter', 'label=com.docker.compose.project=' + project];
  for (const kind of ['container', 'volume', 'network']) {
    const ids = () => docker(kind, 'ls', ...(kind === 'container' ? ['-a'] : []), '-q', ...filter).split('\n').filter(Boolean);
    const found = ids();
    if (found.length) docker(kind, 'rm', ...(kind === 'container' ? ['-f', '-v'] : []), ...found);
    if (ids().length) throw new Error('Docker ' + kind + ' resources remain for ' + project);
  }
}
