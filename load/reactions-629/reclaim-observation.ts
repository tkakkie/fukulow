import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { type Stack } from '../slice5/stack.ts';
import { readPurgeVisit, trackPurgeVisits } from './purge-visits.ts';
import { judgeReclaim, type Sweep } from './reclaim.ts';
import { reclaimOrganizations, sampleReclaim } from './reclaim-fixture.ts';

// Start on a live arm. The cutoff comes from the completing server event; also
// retain the time at which the backlog was actually read.
export async function observeReclaim(stack: Pick<Stack, 'app' | 'sql'>, signal: AbortSignal, calibration: boolean) {
  const tracker = trackPurgeVisits(reclaimOrganizations);
  const samples = new Map<number, Sweep['sample']>();
  const sampleTimes: { sweep: number; atUs: number; observedAt: string; readFinishedAt: string }[] = [];
  const since = new Date().toISOString();
  const child = spawn('docker', ['logs', '--since', since, '--follow', stack.app], { stdio: ['ignore', 'pipe', 'pipe'] });
  const faults: string[] = [];
  const finished = new Promise<void>(resolve => {
    child.once('error', () => { faults.push('Cannot follow purge log'); resolve(); });
    child.once('close', () => resolve());
  });
  const stop = () => { child.kill(); };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  let firstSweep: number | undefined;
  const visit = (line: string) => {
    if (!line.startsWith('{') || faults.length || (calibration && samples.size)) return;
    try {
      const record = readPurgeVisit(line);
      if (!record) return;
      firstSweep ??= record.sweep;
      // The first event may be from a sweep that already started before subscription.
      if (record.sweep === firstSweep) return;
      const complete = tracker.accept(record);
      if (complete) {
        const observedAt = new Date().toISOString();
        samples.set(complete.sweep, sampleReclaim(stack.sql, complete.atUs));
        sampleTimes.push({ ...complete, observedAt, readFinishedAt: new Date().toISOString() });
        if (calibration) stop();
      }
    } catch (error) {
      faults.push(error instanceof Error ? error.message : 'Purge observation failed');
      stop();
    }
  };
  const streams = [child.stdout, child.stderr].map(input => createInterface({ input }).on('line', visit));
  await finished;
  const evidence = tracker.evidence(samples);
  if (!signal.aborted && (!calibration || !samples.size) && !faults.length) {
    faults.push(calibration ? 'Purge log ended before a complete sweep' : 'Purge log ended before the observation window closed');
  }
  signal.removeEventListener('abort', stop);
  for (const stream of streams) stream.close();
  return { ...evidence, sampleTimes, faults,
    ...(!calibration && { verdict: faults.length ? { status: 'INVALID' as const } : judgeReclaim(evidence.sweeps) }) };
}
