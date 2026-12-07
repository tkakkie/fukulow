import { summarizeBlockSamples, type BlockSample } from './block-samples.ts';
import type { ReplayArm, RecordEvidence, runPreflight } from './replay-calibration.ts';
import type { ReplayUnit } from './replay-schedule.ts';
import { withReplayTraffic } from './replay-traffic.ts';
import { config } from './config.ts';
import { judgeBracketMaintenance } from './maintenance.ts';
import { containerLogs, maintenanceIntervals } from './maintenance-log.ts';
import { refillProbe } from './refill-probe.ts';
import { collectRefillEvidence } from './refill-evidence.ts';
import { authorizedExplain } from './authorized-explain.ts';
import { judgeRequests } from './requests.ts';
import type { SnapshotRead } from './statement-observer.ts';
import type { HostStability } from './host-profile.ts';
import { assertSessionWindow } from './session-window.ts';
import { beginCapture, beginEndCapture, captureAfter, waitForQuietHost, type HostEvidence, type RecordHostEvidence } from './quiet-wait.ts';

type Preflight = Awaited<ReturnType<typeof runPreflight>>;
type Requests = Awaited<ReturnType<typeof collectRefillEvidence>>['requests'];

export type BlockResult = {
  requests: Requests;
  maintenance: ReturnType<typeof judgeBracketMaintenance>;
  statements: ReturnType<Preflight['judge']>;
  sampleSummary: ReturnType<typeof summarizeBlockSamples>;
};

export async function timedBlock(input: ReplayArm, unit: ReplayUnit, cohort: number, preflight: Preflight,
  host: HostStability, save: RecordEvidence, saveHost: RecordHostEvidence, signal?: AbortSignal) {
  const { arm, stack, fixture } = input;
  const { readers, discardedWarmupsPerReaderPerBlock: warmups, timedRequestsPerBlock: count } = config.replay;
  return withReplayTraffic(stack, arm, fixture, unit, cohort, async (traffic): Promise<BlockResult> => {
    const isRefill = unit.surface === 'shared-refill';
    // Shared refill uses one fixed cursor per unit in the preregistered schedule.
    const refill = isRefill ? refillProbe(stack, arm, fixture, unit.page(0, warmups)) : null;
    let hostEvidence: HostEvidence | undefined;
    const sessionRecheckCalls = unit.surface === 'websocket' ? preflight.sessionRecheckCalls : undefined;
    const prepare = async () => {
      const warm = await traffic(isRefill ? readers * warmups : warmups, 0, false);
      if (judgeRequests(warm.map(page => page.outcome)).status !== 'PASS') throw new Error('Incomplete replay warm-up');
      save('explain', refill ? refill.explain() : authorizedExplain(input, unit.page(0, warmups)));
      hostEvidence = await waitForQuietHost(host, saveHost, { sessionRecheckCalls, signal });
    };
    let before: SnapshotRead | undefined, after: SnapshotRead | undefined;
    let startMs = NaN, endMs = NaN, startedAt = NaN;
    let sessionWindowOverrun = false;
    let endCapture: ReturnType<typeof beginEndCapture>;
    const begin = () => {
      signal?.throwIfAborted();
      const sessionWindow = hostEvidence?.sessionWindow;
      if (sessionWindow) assertSessionWindow(sessionWindow);
      before = preflight.before(unit.surface, {}, host.name === 'Ubuntu' ? () => {
        if (sessionWindow) assertSessionWindow(sessionWindow);
        beginCapture(host, hostEvidence, signal);
      } : undefined);
      if (sessionWindow) assertSessionWindow(sessionWindow);
      startMs = Date.now();
      if (host.name === 'Ubuntu') startedAt = performance.now();
    };
    const end = () => {
      endMs = Date.now();
      after = preflight.after({}, host.name === 'Ubuntu' ? () => {
        endCapture = beginEndCapture(host, startedAt, signal);
      } : undefined);
      const sessionWindow = hostEvidence?.sessionWindow;
      sessionWindowOverrun = sessionWindow !== undefined && performance.now() >= sessionWindow.closeAt;
    };
    let samples: BlockSample[];
    let requests: Requests;
    let placementMismatch: boolean | undefined;
    if (refill) {
      ({ samples, requests, placementMismatch } = await collectRefillEvidence(refill, async () => {
        await prepare();
        return refill.benchmark(count, begin, end);
      }, count, save));
    } else {
      await prepare();
      begin();
      const pages = await traffic(count / readers, warmups, true);
      end();
      samples = pages;
      requests = judgeRequests(pages.map(page => page.outcome));
    }
    let rawLog: string | undefined;
    let maintenance: ReturnType<typeof judgeBracketMaintenance> | undefined;
    let statements: ReturnType<Preflight['judge']> | undefined;
    try {
      const post = await captureAfter(host, evidence => {
        if (hostEvidence) saveHost({ ...hostEvidence, ...evidence, sessionWindowOverrun });
        else save('host', { before: [], ...evidence, sessionWindowOverrun, timeOriginMs: performance.timeOrigin });
      }, signal, endCapture);
      rawLog = await containerLogs(stack.db);
      maintenance = judgeBracketMaintenance(unit.surface, maintenanceIntervals(rawLog), before, after);
      const checked = before && after ? preflight.judge(unit.surface, samples.length, before, after)
        : { status: 'INVALID' as const, reason: 'timed bracket did not run' };
      statements = checked.status === 'PASS' && sessionWindowOverrun
        ? { status: 'INVALID', reason: 'WebSocket replay crossed its Session recheck window' } : checked;
      if (!post.quiet) throw new Error(`${host.name} was outside preregistered limits at block end`);
      if (placementMismatch) throw new Error('INVALID placement: pgbench affinity differs from the #796 client set');
    } finally {
      save('samples', samples);
      save('bracket', { startMs, endMs, before, after, maintenance, statements, requests });
      if (rawLog !== undefined) save('postgres-log', rawLog);
    }
    return { requests, maintenance, statements, sampleSummary: summarizeBlockSamples(samples) };
  });
}
