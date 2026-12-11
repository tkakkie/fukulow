import assert from 'node:assert/strict';
import { appendFileSync, statSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkContainer, checkCosts, checkDiskSpace, checkDrain, checkTick, type Cost } from './residual-abort.ts';
import { diagnosticDocker } from './residual-docker.ts';
import { cgroupDir, linuxReader, processCpuUs } from './residual-linux.ts';
import { recording } from './residual-plan.ts';
import { openResidualPg } from './residual-postgres.ts';
import { walLabel } from './wal-check-report.ts';
import { lsnBytes } from './window.ts';

export type ResidualSample = {
  target: number; at: number; pg: NonNullable<Awaited<ReturnType<Awaited<ReturnType<typeof openResidualPg>>['sample']>>>;
  linux: ReturnType<ReturnType<typeof linuxReader>>;
};
type TrafficState = {start?: number; drainedMono?: number; error?: unknown};

export function outputFree(dir: string) {
  const {bavail, bsize} = statfsSync(dir);
  return bavail * bsize;
}

export async function sampleResidual(opt: {dir: string; db: string; app: string; client: string; database: string; seconds: number;
  traffic: TrafficState; walBudget: number; checkClaim: () => void; checkRecorder: () => void; signal: AbortSignal;
  startBaseline: (readyMono: number) => void}) {
  const {dir, signal, traffic, database, walBudget} = opt;
  const ids = [opt.db, opt.app, opt.client];
  const engine = diagnosticDocker();
  const inspect = () => Promise.all(ids.map(id => engine.inspect(id, AbortSignal.any([signal, AbortSignal.timeout(recording.observerTimeoutMs)]))));
  const initial = await inspect(), pids = initial.map(container => container.State.Pid);
  initial.forEach(row => checkContainer(row, row, false));
  const [db, app, client] = pids.map(cgroupDir);
  const readLinux = linuxReader(db, app, client);
  const pg = await openResidualPg(opt.db, database, db, signal);
  try {
    const clockTicks = engine.clockTicks();
    const cost = (): Cost => {
      const own = process.cpuUsage();
      const samplerUs = own.user + own.system + [pg.psql, pg.backend, pg.docker]
        .reduce((sum, pid) => sum + processCpuUs(pid, clockTicks), 0);
      return {at: performance.now(), samplerUs};
    };
    const rows: ResidualSample[] = [], costs: Cost[] = [];
    const path = join(dir, 'residual-samples.ndjson');
    let bytes = 0;
    const save = (value: object) => {
      const line = JSON.stringify(value) + '\n';
      bytes += Buffer.byteLength(line);
      assert.ok(bytes <= recording.sampleBytes, 'sampler output exceeded its disk budget');
      appendFileSync(path, line);
    };
    save({label: walLabel, evidence: false, pool: {available: false, reason: 'pinned app has no pool metrics endpoint'}});
    const wall = Date.now(), mono = performance.now();
    let missing = 0, consecutive = 0, idleTicks = 0, maxCorePercent = 0, maxJitterMs = 0;
    let epochs: string | undefined, openingLsn: bigint | undefined, lastLsn: bigint | undefined;
    for (let i = 0;; i++) {
      const target = wall + i * recording.periodMs, targetMono = mono + i * recording.periodMs;
      await sleep(Math.max(0, targetMono - performance.now()), undefined, {signal});
      if (traffic.error) throw traffic.error;
      opt.checkRecorder();
      const tickSignal = AbortSignal.any([signal, AbortSignal.timeout(recording.observerTimeoutMs)]);
      const startJitterMs = performance.now() - targetMono;
      const at = Date.now();
      assert.ok(Math.abs(at - wall - (performance.now() - mono)) <= recording.maxClockSkewMs, 'host clock stepped during recording');
      checkTick(startJitterMs, i, missing, consecutive);
      if (traffic.drainedMono !== undefined) checkDrain(performance.now(), traffic.drainedMono + recording.checkpointDrainMs);
      const mayHaveExited = traffic.start !== undefined && at >= traffic.start + opt.seconds * 1000 - 2;
      const raw = statSync(join(dir, 'k6-raw.ndjson'), {throwIfNoEntry: false})?.size ?? 0;
      const free = outputFree(dir);
      checkDiskSpace(free, recording.outputFloorBytes, raw);
      const linux = readLinux(traffic.drainedMono !== undefined);
      const work = [pg.sample(), inspect(), i % recording.hostCheckTicks === 0
        ? engine.checkHost(ids, pids, tickSignal) : Promise.resolve()] as const;
      opt.checkClaim();
      const [postgres, states] = await Promise.all(work);
      states.forEach((row, index) => checkContainer(initial[index], row, index === 2 && mayHaveExited));
      for (const counters of [linux.db, linux.app, linux.k6]) {
        if (counters) assert.ok(counters.memory.oom === 0 && counters.memory.oom_kill === 0, 'container cgroup observed OOM');
      }
      const current = cost();
      costs.push(current);
      const previous = costs[i - recording.cpuBudgetTicks];
      const finishJitterMs = performance.now() - targetMono;
      const telemetry = {target, at, startJitterMs, finishJitterMs, samplerCpuUs: current.samplerUs, rawK6Bytes: raw, outputFreeBytes: free};
      if (postgres && (linux.k6 || mayHaveExited)) {
        const epoch = JSON.stringify([postgres.started, postgres.wal.stats_reset, postgres.checkpoint.stats_reset, postgres.io.map(row => row.stats_reset)]);
        epochs ??= epoch;
        assert.equal(epoch, epochs, 'PostgreSQL statistics changed epoch');
        assert.ok(postgres.at >= at - recording.maxClockSkewMs && postgres.at <= Date.now() + recording.maxClockSkewMs,
          'PostgreSQL sample clock disagrees with host clock');
        const lsn = lsnBytes(postgres.lsn);
        openingLsn ??= lsn;
        assert.ok(lsn >= (lastLsn ?? lsn) && lsn - openingLsn <= BigInt(walBudget), 'WAL LSN regressed or retention budget crossed');
        lastLsn = lsn;
        const row = {...telemetry, pg: postgres, linux};
        rows.push(row);
        save(row);
        consecutive = 0;
        const checkpointer = postgres.activity.find(a => a.backend_type === 'checkpointer');
        idleTicks = traffic.drainedMono !== undefined && checkpointer?.wait_event === 'CheckpointerMain' ? idleTicks + 1 : 0;
      } else {
        missing++;
        consecutive++;
        idleTicks = 0;
        save({...telemetry, missing: true});
      }
      if (previous) maxCorePercent = Math.max(maxCorePercent, checkCosts(previous, current));
      const jitter = postgres ? finishJitterMs : startJitterMs;
      maxJitterMs = Math.max(maxJitterMs, jitter);
      checkTick(jitter, i + 1, missing, consecutive);
      if (i === 0) {
        assert.ok(rows.length === 1, 'missing opening residual sample');
        opt.startBaseline(performance.now());
      }
      if (idleTicks === 2) {
        checkDrain(performance.now(), traffic.drainedMono! + recording.checkpointDrainMs);
        checkTick(finishJitterMs, i + 1, missing, consecutive, true);
        return {rows, relation: pg.relation, missing, total: i + 1, maxCorePercent, maxJitterMs,
          async checkFinalContainers() {
            (await inspect()).forEach((row, index) => checkContainer(initial[index], row, index === 2));
          }};
      }
    }
  } finally { pg.close(); }
}
