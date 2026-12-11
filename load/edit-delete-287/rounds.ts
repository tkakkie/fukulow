import { snapshot } from '../slice5/stack.ts';
import { verifyWrites, writeCheck } from './correctness.ts';
import { collectDiagnosticArm, runDiagnosticArms } from './diagnostic-arms.ts';
import { databaseWindow, elapsedWall, watchedRelations } from './diagnostics.ts';
import { databaseQuery, searchOutcome, searchVerification } from './database-io.ts';
import type { Fixture } from './fixture.ts';
import { cpuChange, impactArm } from './impact.ts';
import type { Round } from './judge.ts';
import { peakArm, steadyArm } from './memory-arms.ts';
import { schedule, writeArms, type Mode, type Operation } from './plan.ts';
import { peakSampleMs, processSampleMs } from './process-series.ts';
import { replayArm } from './replay-arm.ts';
import type { Restore, RunStack } from './stack.ts';
import { startSwapBlock } from './swap-series.ts';
import { blockSlots, type Scale } from './workload.ts';
import { fixed, sender, type Context } from './write-load.ts';
import type { Accepted, RequestSample } from './traffic.ts';

type Block = keyof NonNullable<Round['checks']>;
const fallbackSampleMs = 5000;
type Options = {
  mode: Mode; smoke: boolean; profile: Scale; stack: RunStack; fixture: Fixture; restore: Restore; signal: AbortSignal;
  guard: () => Promise<void>; save: (row: Round) => void; record: (row: object) => void;
  saveSwap: (row: object) => Promise<void>;
};

async function correctness(context: Context, accepted: Accepted[], record: Options['record']) {
  const {stack, fixture, signal} = context;
  const search = await searchVerification(stack, fixture.organization, signal);
  record({search: search.stdout, exit: search.exit});
  const state = await verifyWrites(query => databaseQuery(stack, query, signal), fixture.organization, fixture.channels,
    fixture.heads, accepted);
  return {...state, searchConsistent: searchOutcome(search)};
}

export async function runRounds(options: Options) {
  const {stack, fixture, profile, smoke, signal, record} = options;
  let previous: string | undefined;
  for (const order of schedule(options.mode)) {
    const row: Round = {round: order.round, typical: {}, maximum: {}, impact: {}, peak: {maximum: {}, expansion: {}},
      replay: {}, checks: {}};
    let stopSwap: Awaited<ReturnType<typeof startSwapBlock>> | undefined;
    const endSwap = async () => {
      const stop = stopSwap;
      stopSwap = undefined;
      await stop?.();
    };
    const begin = async (block: Block | 'G1' | 'G2', diagnostic = false, operation?: Operation) => {
      signal.throwIfAborted();
      await options.guard();
      const start = performance.now();
      const generation = await options.restore(fixture.organization, diagnostic);
      if (generation === previous) throw new Error('Restore did not rotate the history generation');
      previous = generation;
      record({round: row.round, block, diagnostic, restoreMs: performance.now() - start});
      const every = block.startsWith('G4a-') ? peakSampleMs :
        block === 'G4b' || block.startsWith('G3-') ? processSampleMs : fallbackSampleMs;
      stopSwap = await startSwapBlock({round: row.round, block, section: 'workload', diagnostic, operation},
        every, stack, !smoke, signal, options.saveSwap);
      return {stack, fixture, generation, signal};
    };
    const check = async (block: Block, context: Context, accepted: Accepted[],
      responses: readonly Pick<RequestSample, 'error'>[], editedAtMismatch = false) => {
      await endSwap();
      signal.throwIfAborted();
      stopSwap = await startSwapBlock({round: row.round, block, section: 'correctness', diagnostic: false},
        fallbackSampleMs, stack, !smoke, signal, options.saveSwap);
      const started = performance.now();
      const result = writeCheck(await correctness(context, accepted, record), responses, editedAtMismatch);
      row.checks![block] = result;
      record({round: row.round, block, accepted: accepted.length, correctness: result, correctnessMs: performance.now() - started});
      await endSwap();
    };

    try {
      for (const {block, size, operation} of writeArms(order.writes)) {
        const context = await begin(block);
        const watched = watchedRelations(stack);
        const slots = blockSlots(profile, size, operation);
        const rate = profile.writes[size].rate;
        const before = snapshot(stack, watched), start = elapsedWall();
        const result = await fixed(context, sender(context), slots, size, {[operation]: rate}, slots.length * 1000 / rate);
        const after = snapshot(stack, watched);
        const database = databaseWindow(stack, before, after, start, elapsedWall());
        row[size]![operation] = {requests: result.requests, walBytes: database.wal.lsnBytes};
        record({round: row.round, block, operation, database});
        await check(block, context, result.accepted.map(item => item.entry), result.requests);
      }
      for (const arm of order.sendImpact) {
        const block = `G3-${arm}` as const, context = await begin(block);
        const result = await impactArm(context, profile, arm === 'mixed', !smoke);
        row.impact![arm === 'mixed' ? 'mixed' : 'baseline'] = result.raw;
        await check(block, context, result.accepted, 'requests' in result.raw ? result.raw.requests : [],
          result.editedAtMismatch);
      }
      record({round: row.round, block: 'G3', cpuChange: {
        app: cpuChange(row.impact?.baseline?.appCpu, row.impact?.mixed?.appCpu),
        db: cpuChange(row.impact?.baseline?.dbCpu, row.impact?.mixed?.dbCpu),
      }});
      for (const kind of ['maximum', 'expansion'] as const) for (const operation of order.writes) {
        const block = `G4a-${kind}-${operation}` as const, context = await begin(block);
        const result = await peakArm(context, profile, kind, operation, !smoke);
        row.peak![kind]![operation] = result.raw;
        await check(block, context, result.accepted, result.raw.outcomes);
      }
      const steady = await begin('G4b');
      const result = await steadyArm(steady, profile, !smoke);
      row.steady = result.raw;
      await check('G4b', steady, result.accepted, result.raw.requests);
      for (const arm of order.replay) {
        const block = `G6-${arm}` as const, context = await begin(block);
        const result = await replayArm(context, profile, arm === 'mixed', smoke);
        row.replay![arm] = result.raw;
        await check(block, context, result.accepted, result.raw.preparation, result.editedAtMismatch);
      }
      // Statement logging perturbs latency and WAL. Collect it on separately restored, report-only arms.
      await runDiagnosticArms(row.round, signal, record, async (block, size, operation) =>
        collectDiagnosticArm(await begin(block, true, operation), profile, size, operation), endSwap);
    } finally {
      await endSwap();
      options.save(row);
    }
  }
}
