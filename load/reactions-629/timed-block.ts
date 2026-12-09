import { joinBlockHalves, summarizeBlockSamples, type BlockSample } from './block-samples.ts';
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
import { assertSessionWindow, type SessionWindow } from './session-window.ts';
import { beginCapture, beginEndCapture, captureAfter, waitForQuietHost, type HostEvidence } from './quiet-wait.ts';
import { poolUbuntuBlockCpu, quietUbuntuHost } from './ubuntu-stability.ts';

type Preflight = Awaited<ReturnType<typeof runPreflight>>;
type Requests = Awaited<ReturnType<typeof collectRefillEvidence>>['requests'];
type SaveHost = (evidence: HostEvidence, half?: number) => void;

export type BlockResult = {
  requests: Requests;
  maintenance: ReturnType<typeof judgeBracketMaintenance>;
  statements: ReturnType<Preflight['judge']>;
  sampleSummary: ReturnType<typeof summarizeBlockSamples>;
};

const io = { withReplayTraffic, authorizedExplain, waitForQuietHost, containerLogs, now: () => performance.now() };
const noBracket = { status: 'INVALID', reason: 'timed bracket did not run' } as const;
const crossedWindow = { status: 'INVALID', reason: 'WebSocket replay crossed its Session recheck window' } as const;

export async function timedBlock(input: ReplayArm, unit: ReplayUnit, cohort: number, preflight: Preflight,
  host: HostStability, save: RecordEvidence, saveHost: SaveHost, signal?: AbortSignal, deps = io): Promise<BlockResult> {
  const { arm, stack, fixture } = input;
  const { readers, discardedWarmupsPerReaderPerBlock: warmups, timedRequestsPerBlock: count } = config.replay;
  const split = host.name === 'Ubuntu' && unit.surface === 'websocket';
  return deps.withReplayTraffic(stack, arm, fixture, unit, cohort, async traffic => {
    const isRefill = unit.surface === 'shared-refill';
    // Shared refill uses one fixed cursor per unit in the preregistered schedule.
    const refill = isRefill ? refillProbe(stack, arm, fixture, unit.page(0, warmups)) : null;
    const warm = async () => {
      const pages = await traffic(isRefill ? readers * warmups : warmups, 0, false);
      if (judgeRequests(pages.map(page => page.outcome)).status !== 'PASS') throw new Error('Incomplete replay warm-up');
      if (!refill) save('explain', deps.authorizedExplain(input, unit.page(0, warmups)));
    };
    const runInterval = async (perLane: number, offset: number, half?: number, previousWindow?: SessionWindow) => {
      const record: RecordEvidence = (name, value) => save(half === undefined ? name : `${name}-half-${half}`, value);
      const recordHost = (value: HostEvidence) => saveHost(value, half);
      let hostEvidence: HostEvidence | undefined;
      const qualify = async (qualificationSignal = signal) => {
        const evidence = await deps.waitForQuietHost(host, value => {
          if (!qualificationSignal?.aborted) recordHost(value);
        }, {
          sessionRecheckCalls: unit.surface === 'websocket' ? preflight.sessionRecheckCalls : undefined,
          signal: qualificationSignal,
        });
        qualificationSignal?.throwIfAborted();
        hostEvidence = evidence;
        const window = hostEvidence.sessionWindow;
        if (split && (!window || (previousWindow && (window.calls <= previousWindow.calls || window.openAt < previousWindow.closeAt)))) {
          throw new Error('Missing fresh WebSocket Session recheck window');
        }
      };
      let before: SnapshotRead | undefined, after: SnapshotRead | undefined;
      let startMs = NaN, endMs = NaN, startedAt = NaN, timedMs = NaN;
      let sessionWindowOverrun = false;
      let endCapture: ReturnType<typeof beginEndCapture>;
      const begin = () => {
        signal?.throwIfAborted();
        const window = hostEvidence?.sessionWindow;
        if (window) assertSessionWindow(window, deps.now());
        before = preflight.before(unit.surface, {}, host.name === 'Ubuntu' ? () => {
          if (window) assertSessionWindow(window, deps.now());
          beginCapture(host, hostEvidence, signal);
        } : undefined);
        if (window) assertSessionWindow(window, deps.now());
        startMs = Date.now();
        if (host.name === 'Ubuntu') startedAt = deps.now();
      };
      const end = () => {
        endMs = Date.now();
        if (split) timedMs = deps.now() - startedAt;
        after = preflight.after({}, host.name === 'Ubuntu' ? () => {
          endCapture = beginEndCapture(host, startedAt, signal, split);
        } : undefined);
        const window = hostEvidence?.sessionWindow;
        sessionWindowOverrun = window !== undefined && deps.now() >= window.closeAt;
      };
      let samples: BlockSample[];
      let requests: Requests;
      let placementMismatch: boolean | undefined;
      if (refill) {
        ({ samples, requests, placementMismatch } = await collectRefillEvidence(refill, async () => {
          await warm();
          return refill.benchmark(count, async prepareSignal => {
            const explain = await refill.explain(prepareSignal);
            prepareSignal.throwIfAborted();
            save('explain', explain);
            await qualify(prepareSignal);
          }, begin, end, signal);
        }, count, record));
      } else {
        if (half !== 2) await warm();
        await qualify();
        begin();
        const pages = await traffic(perLane, offset, true);
        end();
        samples = pages;
        requests = judgeRequests(pages.map(page => page.outcome));
      }
      let rawLog: string | undefined;
      let maintenance: BlockResult['maintenance'] | undefined;
      let statements: BlockResult['statements'] | undefined;
      try {
        const post = await captureAfter(host, evidence => {
          if (hostEvidence) recordHost({ ...hostEvidence, ...evidence, sessionWindowOverrun });
          else record('host', { before: [], ...evidence, sessionWindowOverrun, timeOriginMs: performance.timeOrigin });
        }, signal, endCapture);
        rawLog = await deps.containerLogs(stack.db);
        maintenance = judgeBracketMaintenance(unit.surface, maintenanceIntervals(rawLog), before, after);
        if (!split) {
          const checked = before && after ? preflight.judge(unit.surface, samples.length, before, after) : noBracket;
          statements = checked.status === 'PASS' && sessionWindowOverrun ? crossedWindow : checked;
          if (!post.quiet) throw new Error(`${host.name} was outside preregistered limits at block end`);
        } else {
          if (sessionWindowOverrun) {
            statements = crossedWindow;
            throw new Error(crossedWindow.reason);
          }
          if (samples.length !== perLane * readers || !before || !after)
            throw new Error('Incomplete timed WebSocket half');
          // The host conditions apply at each close. CPU is judged over the whole block.
          if (!quietUbuntuHost(post))
            throw new Error('Ubuntu was outside preregistered limits at block end');
        }
        if (placementMismatch) throw new Error('INVALID placement: pgbench affinity differs from the #796 client set');
        return { samples, requests, maintenance, statements, before, after, timedMs, post, window: hostEvidence?.sessionWindow };
      } finally {
        record('samples', samples);
        record('bracket', { startMs, endMs, before, after, maintenance, statements, requests, ...(split && { timedMs }) });
        if (rawLog !== undefined) record('postgres-log', rawLog);
      }
    };

    if (!split) {
      const result = await runInterval(count / readers, warmups);
      return { requests: result.requests, maintenance: result.maintenance, statements: result.statements ?? noBracket,
        sampleSummary: summarizeBlockSamples(result.samples) };
    }

    const perLane = count / readers / 2;
    const first = await runInterval(perLane, warmups, 1);
    const second = await runInterval(perLane, warmups + perLane, 2, first.window);
    signal?.throwIfAborted();
    const cpu = poolUbuntuBlockCpu(first.post, second.post);
    save('cpu', cpu);
    if (!cpu.quiet) throw new Error('Ubuntu was outside preregistered limits at block end');

    const samples = joinBlockHalves(first.samples, second.samples, readers);
    const requests = judgeRequests(samples.map(sample => sample.outcome!));
    const maintenance = first.maintenance.status === 'PASS' ? second.maintenance : first.maintenance;
    const intervals = [first, second].flatMap(({ before, after }) => before && after ? [{ before, after }] : []);
    const statements = intervals.length === 2 ? preflight.judgeIntervals(unit.surface, samples.length, intervals) : noBracket;
    save('samples', samples);
    save('bracket', { timedMs: first.timedMs + second.timedMs, maintenance, statements, requests });
    return { requests, maintenance, statements, sampleSummary: summarizeBlockSamples(samples) };
  });
}
