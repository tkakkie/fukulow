import type { Stack } from '../../slice5/stack.ts';
import { checkIoResets, ioSnapshot } from './p2-db.ts';
import { checkCommitLogging, commitLog } from './p2-db-log.ts';
import { beforeSampleGate, databaseDevices } from './p2-host.ts';
import { schedDeltas, schedSnapshot } from './p2-schedstat.ts';
import { procCpu } from './p2-proc.ts';
import { startWaitSampler } from './p2-waits.ts';
import type { Save } from './window.ts';

export function repeatWindow(id: string, stack: Stack, save: Save, groups: Parameters<typeof schedSnapshot>[0],
  rehearsal: boolean, maxIoWaitPercent?: number) {
  let drainCpu: ReturnType<typeof procCpu>;
  let diagnostics: ReturnType<typeof commitLog> | undefined;
  let boundaries: Record<string, string> = {};
  const mark = (stage: string, persist = true) => {
    boundaries = { ...boundaries, [stage]: new Date().toISOString() };
    if (persist) save('boundaries.json', boundaries);
  };
  return {
    id,
    async setup() {
      mark('stackReady');
      save('devices.json', databaseDevices(stack));
      if (rehearsal) {
        try { save('commit-logging-check.json', { ok: true, ...await checkCommitLogging(stack) }); }
        catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          save('commit-logging-check.json', { ok: false, reason });
          throw new Error(`P2 rehearsal COMMIT logging check failed: ${reason}`);
        }
      }
      mark('fixtureStart');
    },
    mark,
    startDrain() { mark('warmupDrain'); drainCpu = procCpu(); },
    async sample<T>(run: () => Promise<T>) {
      const postgresBefore = ioSnapshot(stack);
      const schedBefore = schedSnapshot(groups);
      save('instrument-before.json', { postgres: postgresBefore, sched: schedBefore });
      beforeSampleGate(drainCpu, save, maxIoWaitPercent);
      const sampler = await startWaitSampler(stack);
      let result: T;
      let waits: Awaited<ReturnType<typeof sampler.stop>> | undefined;
      let completed = false;
      try {
        result = await run();
        completed = true;
      } finally {
        const clientExit = Date.now();
        try {
          waits = await sampler.stop();
          mark('waitSamplerStopped');
          save('wait-events.json', { ...waits, clientExit, clientStart: Date.parse(boundaries.measuredStart) });
        } catch (error) {
          if (completed) throw error;
        }
      }
      if (!boundaries.measuredStart) throw new Error('P2 measured client start marker missing');
      const schedAfter = schedSnapshot(groups);
      const postgresAfter = ioSnapshot(stack);
      save('instrument-after.json', { postgres: postgresAfter, sched: schedAfter, runDelay: schedDeltas(schedBefore, schedAfter) });
      checkIoResets(postgresBefore, postgresAfter);
      if (rehearsal && waits?.cpu.status === 'unavailable')
        throw new Error(`P2 rehearsal wait-sampler CPU unavailable: ${waits.cpu.reason}`);
      return result;
    },
    onLog(log: string) {
      diagnostics = commitLog(log, { user: 'fukulow_app' });
      save('postgres-log.json', diagnostics);
    },
    logCounts() {
      if (!diagnostics) throw new Error('P2 PostgreSQL log boundary missing');
      return { serverCommitsLogged: diagnostics.commits.length, serverLockWaitLogs: diagnostics.lockWaits.length };
    },
  };
}
