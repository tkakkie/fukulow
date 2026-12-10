import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { checkDiskSpace } from './residual-abort.ts';
import { buildBins } from './residual-bins.ts';
import { checkpointPhases, visibilityWork } from './residual-log.ts';
import { recording } from './residual-plan.ts';
import { outputFree, sampleResidual } from './residual-sampler.ts';
import { signals } from './residual-signals.ts';
import { compactTraffic } from './residual-traffic.ts';
import type { prepareTraffic } from './traffic.ts';
import { markSql, vacuumLog } from './vacuum-log.ts';
import { checkpointLog } from './wal-check-log.ts';
import { walPlan } from './wal-check-report.ts';
import { parseWalTraffic } from './wal-check-traffic.ts';

const exec = promisify(execFile);

export async function collectResidual(opt: {dir: string; db: string; app: string; database: string; marker: string;
  seconds: number; sql: (query: string) => Promise<string>; client: Awaited<ReturnType<typeof prepareTraffic>>;
  checkClaim: () => void; walBudget: number; signal: AbortSignal}) {
  const {dir, db, client, database, marker, seconds, sql} = opt;
  const controller = new AbortController();
  const signal = AbortSignal.any([opt.signal, controller.signal]);
  const traffic: {start?: number; drainedMono?: number; error?: unknown} = {};
  let stdoutSummary = '';
  let baseline!: (mono: number) => void;
  const ready = new Promise<number>(resolve => { baseline = resolve; });
  await sql(markSql('BEGIN', marker));
  const run = async () => {
    const readyMono = await Promise.race([ready, sleep(10_000, undefined, {signal}).then(() => {
      throw new Error('residual baseline did not start');
    })]);
    await sleep(Math.max(0, readyMono + recording.baselineMs - performance.now()), undefined, {signal});
    await client.release();
    traffic.start = await Promise.race([client.start, sleep(5000, undefined, {signal}).then(() => {
      throw new Error('k6 omitted its arrival start');
    })]);
    stdoutSummary = await Promise.race([client.result, sleep(seconds * 1000 + recording.maxTrafficDrainMs, undefined, {signal}).then(() => {
      throw new Error('k6 exceeded its traffic and drain deadline');
    })]);
    traffic.drainedMono = performance.now();
  };
  const running = run().catch(error => { traffic.error = error; controller.abort(error); });
  try {
    const sampled = await sampleResidual({...opt, client: client.id,
      traffic, signal, checkRecorder: client.checkRecorder, startBaseline: baseline});
    await running;
    signal.throwIfAborted();
    const start = traffic.start!, end = start + seconds * 1000;
    const {rows, relation, missing, total, maxCorePercent, maxJitterMs} = sampled;
    const first = rows[0], last = rows.at(-1)!;
    assert.ok(start - first.at >= recording.baselineMs && last.at >= end, 'sampling does not span the registered window');
    const raw = join(dir, 'k6-raw.ndjson');
    checkDiskSpace(outputFree(dir), recording.outputFloorBytes, statSync(raw).size);
    writeFileSync(join(dir, 'k6.log'), stdoutSummary);
    const summary = parseWalTraffic(stdoutSummary, seconds * walPlan.rate);
    const points = await compactTraffic(raw, join(dir, 'k6-timeline.ndjson'), client.sends, summary, start, end, last.at, signal);
    await sql(markSql('END', marker));
    const {stdout, stderr} = await exec('docker', ['logs', db], {encoding: 'utf8', signal, timeout: 10_000, maxBuffer: recording.logBytes});
    const log = stdout + '\n' + stderr;
    assert.ok(Buffer.byteLength(log) + Buffer.byteLength(stdoutSummary) <= recording.logBytes, 'logs exceeded their disk budget');
    writeFileSync(join(dir, 'postgres.log'), log);
    checkpointLog(log, marker, start, end, last.pg.at);
    vacuumLog(log, marker, database, start, end, {start: first.pg.at, end: last.pg.at});
    const checkpoints = checkpointPhases(log, first.pg.at, last.pg.at);
    const visibility = visibilityWork(log, database, first.pg.at);
    const {measurements, thresholds} = signals(rows, start, checkpoints, relation);
    const bins = buildBins(client.sends, measurements, start, checkpoints, seconds);
    await sampled.checkFinalContainers();
    return {start, end, sampledFrom: first.at, sampledThrough: last.at, traffic: summary, lateIssues: client.sends.filter(s => s.issued >= end).length, k6Points: points.length,
      samples: {missing, total, maxCorePercent, maxJitterMs}, checkpoints, visibility, thresholds, bins};
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    controller.abort();
    await running;
  }
}
