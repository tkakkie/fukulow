import { setTimeout as delay } from 'node:timers/promises';
import { quantiles } from '../sql-probes/515-replay/measure.ts';
import { commandBudget, observationFailure } from './bounded-exec.ts';
import { config, type Arm } from './config.ts';
import { readTimeline } from './http-replay.ts';
import { runPreflight, type RecordEvidence, type ReplayArm } from './replay-calibration.ts';
import { replayPoints, replayUnitCount, replayUnits, type ReplayUnit } from './replay-schedule.ts';
import { readPage } from './replay-traffic.ts';
import { timedBlock, type BlockResult } from './timed-block.ts';
import { replayProtocol } from './replay-protocol.ts';
import type { HostStability, OpenHost } from './host-profile.ts';
import { quietWaitEntry, replayResults, summarizeQuietWaits, type Result } from './replay-results.ts';
import { beginCapture, beginEndCapture, captureAfter, waitForQuietHost, type HostEvidence } from './quiet-wait.ts';

type QuietWaitKind = 'blocks' | 'timelineProbes';
type RecordQuietWait = (kind: QuietWaitKind, file: string, evidence: HostEvidence) => void;

async function runReplayPoint(arms: Record<Arm, ReplayArm>, save: RecordEvidence, recordQuietWait: RecordQuietWait,
  openHost: OpenHost, signal?: AbortSignal): Promise<Result[]> {
  const units = { A: replayUnits(arms.A.cell, arms.A.fixture), B: replayUnits(arms.B.cell, arms.B.fixture) };
  const prepare = async (arm: Arm) => {
    const input = arms[arm];
    for (const unit of units[arm]) {
      signal?.throwIfAborted();
      await readPage(input.stack, arm, input.fixture, unit.page(0, 0));
    }
    return runPreflight(input, (name, value) => save(`${arm}-${name}`, value), false);
  };
  const preflight = { B: await prepare('B'), A: await prepare('A') };
  const host = await openHost([arms.A.stack, arms.B.stack], commandBudget(signal)).catch(error => {
    save('host-initial', { failure: observationFailure(error, signal) });
    throw error;
  });
  return withReplayHostChecks(host, save, () => measureReplayPoint(arms, units, preflight, host, save, recordQuietWait, signal), signal);
}

export async function withReplayHostChecks<T>(host: HostStability, save: RecordEvidence, run: () => Promise<T>, signal?: AbortSignal) {
  if (host.name === 'Mac') return run();
  const boundary = async (where: 'start' | 'end') => {
    const file = where === 'start' ? 'host-initial' : 'host-final';
    const record = await host.capturePoint(commandBudget(signal), where).catch(error => {
      save(file, { failure: observationFailure(error, signal) });
      throw error;
    });
    save(file, record);
    if (!record.valid) throw new Error(`INVALID Ubuntu host conditions at replay point ${where}`);
  };
  await boundary('start');
  let completed = false;
  try {
    const results = await run();
    completed = true;
    return results;
  } finally {
    await boundary('end').catch(error => { if (completed) throw error; });
  }
}

async function measureReplayPoint(arms: Record<Arm, ReplayArm>, units: Record<Arm, ReplayUnit[]>,
  preflight: Record<Arm, Awaited<ReturnType<typeof runPreflight>>>, host: HostStability, save: RecordEvidence,
  recordQuietWait: RecordQuietWait, signal?: AbortSignal): Promise<Result[]> {
  const saveHost = (kind: QuietWaitKind, file: string) => (evidence: HostEvidence) => {
    recordQuietWait(kind, file, evidence);
    save(file, evidence);
  };
  const results: Result[] = [];
  const timeline = new Map<string, number>();
  for (const [index, unit] of units.A.entries()) {
    const blocks: Record<Arm, BlockResult[]> = { A: [], B: [] };
    for (const [block, order] of config.replay.blockOrder.entries()) {
      for (const arm of order) {
        signal?.throwIfAborted();
        const prefix = [unit.label, unit.surface, block + 1, arm].join('-');
        const result = await timedBlock(arms[arm], units[arm][index], index * config.replay.blockOrder.length + block,
          preflight[arm], host, (name, value) => save(prefix + '-' + name, value),
          (evidence, half) => saveHost('blocks', prefix + '-host' + (half === undefined ? '' : `-half-${half}`))(evidence), signal);
        blocks[arm].push(result);
        await delay(config.replay.stabilization.cooldownMs, undefined, { signal });
      }
    }
    const { stack, fixture, cell, reactors } = arms.A;
    const channel = unit.page(0, 0).channel.id;
    if (!timeline.has(channel)) {
      signal?.throwIfAborted();
      const { readers, discardedWarmupsPerReaderPerBlock: warmups, timedRequestsPerBlock } = config.replay;
      await Promise.all(Array.from({ length: readers }, async (_, reader) => {
        for (let i = 0; i < warmups; i++) await readTimeline(stack.base, fixture, channel, reader, false);
      }));
      const saveTimelineHost = saveHost('timelineProbes', unit.label + '-timeline-host');
      const hostEvidence = await waitForQuietHost(host, saveTimelineHost, {
        signal, failureMessage: `${host.name} was outside the timeline quiet window`,
      });
      signal?.throwIfAborted();
      const lane = async (reader: number) => {
        const samples = [];
        for (let i = 0; i < timedRequestsPerBlock / readers; i++)
          samples.push((await readTimeline(stack.base, fixture, channel, reader, true))!);
        return samples;
      };
      preflight.A.assertLoggingOff();
      beginCapture(host, hostEvidence, signal);
      const startedAt = host.name === 'Ubuntu' ? performance.now() : NaN;
      const lanes = await Promise.all(Array.from({ length: readers }, (_, i) => lane(i)));
      const endCapture = beginEndCapture(host, startedAt, signal);
      preflight.A.assertLoggingOff();
      const raw = lanes.flat();
      save(unit.label + '-timeline', raw);
      const post = await captureAfter(host, evidence => saveTimelineHost({ ...hostEvidence, ...evidence }), signal, endCapture);
      if (!post.quiet) throw new Error(`${host.name} was outside preregistered limits at timeline end`);
      timeline.set(channel, quantiles(raw).p95);
      await delay(config.replay.stabilization.cooldownMs, undefined, { signal });
    }
    results.push({ cell, reactors, label: unit.label, surface: unit.surface, blocks, timelineP95Ms: timeline.get(channel)! });
  }
  // Collect protocol evidence after both arms finish timing, before either stack is torn down.
  if (arms.A.cell === 'a') {
    signal?.throwIfAborted();
    const B = await replayProtocol(arms.B, units.B, save, signal);
    const A = await replayProtocol(arms.A, units.A, save, signal);
    for (const [index, row] of results.entries()) row.protocolRequests = { A: A[index], B: B[index] };
  }
  return results;
}

// Provision fresh arm databases for each point. The caller owns the host claim
// and approval record, including cleanup if provisioning or preflight fails.
export async function runReplaySuite(
  withPoint: (point: typeof replayPoints[number], run: (arms: Record<Arm, ReplayArm>) => Promise<Result[]>) => Promise<Result[]>,
  save: RecordEvidence,
  openHost: OpenHost,
  signal?: AbortSignal,
) {
  const results: Result[] = [];
  const waits = {
    blocks: new Map<string, ReturnType<typeof quietWaitEntry>>(),
    timelineProbes: new Map<string, ReturnType<typeof quietWaitEntry>>(),
  };
  const recordQuietWait: RecordQuietWait = (kind, file, evidence) => {
    const { nonQuietSamples, boundHit, sessionWindowRealignments } = evidence.quietWait;
    if (nonQuietSamples || boundHit || sessionWindowRealignments) waits[kind].set(file, quietWaitEntry(file + '.json', evidence));
  };
  const quietWait = () => ({
    blocks: summarizeQuietWaits([...waits.blocks.values()]),
    timelineProbes: summarizeQuietWaits([...waits.timelineProbes.values()]),
  });
  for (const point of replayPoints) {
    const prefix = `${point.cell}-${point.reactors}`;
    try {
      signal?.throwIfAborted();
      const pointResults = await withPoint(point, arms => {
        if (arms.B.stack.db === arms.A.stack.db || arms.B.fixture.hashes.base !== arms.A.fixture.hashes.base ||
            arms.B.fixture.hashes.expansion !== arms.A.fixture.hashes.expansion) throw new Error('Unmatched replay fixture or database');
        return runReplayPoint(arms, (file, data) => save(prefix + '-' + file, data),
          (kind, file, evidence) => recordQuietWait(kind, prefix + '-' + file, evidence), openHost, signal);
      });
      const expected = replayUnitCount(point.cell);
      if (!expected || pointResults.length !== expected) {
        throw new Error(`Expected ${expected} replay results for ${prefix}, received ${pointResults.length}`);
      }
      results.push(...pointResults);
    } catch (error) {
      save('results', { status: 'INVALID', stoppedAt: point, completed: replayResults(results), quietWait: quietWait(),
        reason: error instanceof Error && !('stderr' in error) ? error.message : 'Replay command failed' });
      throw error;
    }
  }
  const cells = replayResults(results);
  const status: 'INVALID' | 'FAIL' | 'PASS' = cells.some(cell => cell.verdict.status === 'INVALID') ? 'INVALID'
    : cells.some(cell => cell.verdict.status === 'FAIL') ? 'FAIL' : 'PASS';
  const summary = { status, cells, quietWait: quietWait() };
  save('results', summary);
  return summary;
}
