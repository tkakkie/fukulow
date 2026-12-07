import { mkdirSync, readFileSync } from 'node:fs';
import type { Executor } from './dms-formal-exec.ts';
import { hostCommandTimeoutMs, redactHostText, saveHostLog, startHostSampler } from './dms-formal-host-records.ts';
import { dbLogStreamLimits, startDbLogStream, startVmLogStream } from './dms-formal-log-stream.ts';
import { saveSeedDbLogs } from './dms-formal-seed-diagnostic.ts';
import { startSeedSamplers } from './dms-formal-seed-samplers.ts';

export const seedDbLogMs = { normal: 30_000, fast: 15_000 };
// The host sampler's last tick (two parallel commands) and executor teardown after an aborted sampler exec.
export const hostStopMaxMs = hostCommandTimeoutMs + 1_000, abortSettleMs = 1_000;
export const formalSeedDbLogReserveMs = dbLogStreamLimits.markerCommandMs + dbLogStreamLimits.fastMarkerWaitMs + abortSettleMs;
export const samplerStopEndMs = (end: number, dbLogReserveMs = seedDbLogMs.fast) => end - dbLogReserveMs - hostStopMaxMs - abortSettleMs;

type Options = {
  exec: Executor; container: string; directory: string; rawDirectory: string; local: boolean; ubuntu?: boolean; vmLogDirectory?: string;
  secrets: string[]; baseline?: boolean; signal: AbortSignal; collectionEnd: () => number; hostLogTimeout: () => number;
  runDbLogTimeoutMs?: number;
};

export function seedInstrumentation({
  exec, container, directory, rawDirectory, local, ubuntu = false, vmLogDirectory, secrets, baseline, signal, collectionEnd, hostLogTimeout, runDbLogTimeoutMs = 0,
}: Options) {
  let stopSamplers: ReturnType<typeof startSeedSamplers> | undefined;
  let stopHost: ReturnType<typeof startHostSampler> | undefined;
  let stopDbLog: ReturnType<typeof startDbLogStream> | undefined;
  let stopVmLog: ReturnType<typeof startVmLogStream> | undefined;
  const collectionFailures: string[] = [];
  const redact = (text: string) => redactHostText(text, { secrets });
  // Formal runs also save a run-wide DB log before cleanup. Reserve time for it while still allowing the
  // sampler stop command and the seed log marker when interrupted.
  const end = () => collectionEnd() - runDbLogTimeoutMs;
  const dbLogReserveMs = runDbLogTimeoutMs ? formalSeedDbLogReserveMs : seedDbLogMs.fast;

  function start() {
    mkdirSync(directory, { mode: 0o700 });
    // The diagnostic baseline skips the samplers but still follows Docker VM log rotations.
    if (!baseline) {
      mkdirSync(rawDirectory, { recursive: true, mode: 0o700 });
      stopSamplers = startSeedSamplers(exec, container, { kernel: directory + '/db-kernel.txt', postgres: directory + '/db-samples.txt' }, rawDirectory, redact);
      if (local) stopHost = startHostSampler(exec, directory + '/host-samples.jsonl', undefined, undefined, ubuntu);
      // The DB log can rotate during the seed, so follow it while it runs.
      stopDbLog = startDbLogStream(exec, container, directory + '/db.log', rawDirectory);
    }
    if (local && vmLogDirectory !== undefined) stopVmLog = startVmLogStream(vmLogDirectory, directory + '/docker-vm', redact);
  }

  async function collect(startedAtMs: number, endedAtMs: number, afterDbLog?: (dbLog: string | undefined, failures: string[]) => void) {
    // The live end time also applies when an interrupt arrives during collection.
    const samplers = baseline ? undefined : await stopSamplers?.({ hurry: signal, untilMs: () => samplerStopEndMs(end(), dbLogReserveMs) }).catch(() => undefined);
    const host = baseline ? undefined : await stopHost?.().catch(() => undefined);
    if (!baseline) {
      if (!samplers) collectionFailures.push('db-kernel.txt', 'db-samples.txt');
      else collectionFailures.push(...samplers.failures.map(reason => (reason.startsWith('kernel') ? 'db-kernel.txt: ' : 'db-samples.txt: ') + reason));
      if (local && !host?.complete) collectionFailures.push('host-samples.jsonl');
    }
    const dbLogMs = Math.min(signal.aborted ? seedDbLogMs.fast : seedDbLogMs.normal, end() - Date.now());
    let dbLogStream;
    if (stopDbLog) {
      // Even with no time left, stop the follower and remove the raw stream.
      const dbLogEnd = Date.now() + Math.max(0, dbLogMs);
      dbLogStream = await stopDbLog({ hurry: signal, untilMs: () => Math.min(dbLogEnd, end()) }).catch(() => undefined);
      if (dbLogStream) collectionFailures.push(...dbLogStream.failures);
      else collectionFailures.push('db.log: stream stop failed');
    } else if (dbLogMs < 1_000) collectionFailures.push('db.log: skipped, no time left before cleanup');
    else try { await saveSeedDbLogs(exec, container, directory + '/db.log', dbLogMs); }
    catch { collectionFailures.push('db.log'); }

    if (afterDbLog) {
      let dbLog: string | undefined;
      for (const name of ['db.log', 'db.log.partial']) {
        try { dbLog = readFileSync(directory + '/' + name, 'utf8'); break; } catch { /* Try the other name. */ }
      }
      afterDbLog(dbLog, collectionFailures);
    }
    const collection = { collectionFailures, collectionMissing: samplers?.missing ?? [], samplers: samplers ?? null,
      dbLogStream: dbLogStream ?? null };
    if (!local) {
      const unavailable = { status: 'unavailable' as const, reason: 'unavailable on the SSH target' };
      return { ...collection, hostSamples: unavailable, vmLogs: unavailable, hostLog: unavailable };
    }
    const vmLogs = ubuntu ? { status: 'unavailable' as const, reason: 'Native Docker Engine has no Desktop VM. Daemon events are in the system journal.' }
      : stopVmLog ? stopVmLog({ untilMs: end }) : { status: 'failed' as const, reason: 'Docker VM log stream not started' };
    const hostLog = await saveHostLog(exec, directory + '/host.log', startedAtMs, endedAtMs, redact,
      { timeoutMs: hostLogTimeout(), signal, skip: signal.aborted, ubuntu });
    for (const [name, record] of [['docker-vm', vmLogs], ['host.log', hostLog]] as const)
      if (record.status !== 'complete' && record.status !== 'unavailable') collectionFailures.push(`${name}: ${record.status}`);
    return { ...collection, hostSamples: host ?? null, vmLogs, hostLog };
  }

  return { start, collect, collectionFailures };
}

type Collectors = ReturnType<typeof seedInstrumentation>;
type Collection = Awaited<ReturnType<Collectors['collect']>>;
export type FormalSeedInstrumentation = {
  directory: 'formal'; collectionFailures: string[]; collection?: Omit<Collection, 'collectionFailures'>;
};

export async function instrumentFormalSeed(collectors: Collectors, seed: () => Promise<unknown>, record: (result: FormalSeedInstrumentation) => void) {
  const startedAtMs = Date.now();
  const { collectionFailures } = collectors;
  try { collectors.start(); }
  catch { collectionFailures.push('Seed instrumentation startup failed'); }
  try { await seed(); }
  finally {
    let collection: FormalSeedInstrumentation['collection'];
    try {
      const { collectionFailures: _, ...details } = await collectors.collect(startedAtMs, Date.now());
      collection = details;
    } catch { collectionFailures.push('Seed instrumentation collection failed'); }
    record({ directory: 'formal', collectionFailures, collection });
  }
}
