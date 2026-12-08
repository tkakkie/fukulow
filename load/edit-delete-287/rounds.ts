import { snapshot } from '../slice5/stack.ts';
import { verifyWrites } from './correctness.ts';
import { databaseWindow, exactFullPageImages, elapsedWall, logs, transactionTimes, watchedRelations } from './diagnostics.ts';
import { databaseQuery, searchOutcome, searchVerification } from './database-io.ts';
import type { Fixture } from './fixture.ts';
import { cpuChange, impactArm } from './impact.ts';
import type { Round } from './judge.ts';
import { peakArm, steadyArm } from './memory-arms.ts';
import { rotate, schedule, type Mode } from './plan.ts';
import { replayArm } from './replay-arm.ts';
import type { Restore, RunStack } from './stack.ts';
import { blockSlots, type Scale } from './workload.ts';
import { fixed, sender, type Context } from './write-load.ts';
import type { Accepted } from './traffic.ts';

type Block = keyof NonNullable<Round['checks']>;
type Options = {
  mode: Mode; smoke: boolean; profile: Scale; stack: RunStack; fixture: Fixture; restore: Restore; signal: AbortSignal;
  guard: () => Promise<void>; save: (row: Round) => void; record: (row: object) => void;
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
    const begin = async (block: Block, diagnostic = false) => {
      signal.throwIfAborted();
      await options.guard();
      const start = performance.now();
      const generation = await options.restore(fixture.organization, diagnostic);
      if (generation === previous) throw new Error('Restore did not rotate the history generation');
      previous = generation;
      record({round: row.round, block, diagnostic, restoreMs: performance.now() - start});
      return {stack, fixture, generation, signal};
    };
    const check = async (block: Block, context: Context, accepted: Accepted[]) => {
      signal.throwIfAborted();
      const started = performance.now();
      const result = await correctness(context, accepted, record);
      row.checks![block] = result;
      record({round: row.round, block, accepted: accepted.length, correctness: result, correctnessMs: performance.now() - started});
    };

    try {
      for (const [block, size] of [['G1', 'typical'], ['G2', 'maximum']] as const) {
        const context = await begin(block);
        const watched = watchedRelations(stack);
        const send = sender(context);
        const accepted: Accepted[] = [];
        for (const operation of order.writes) {
          const slots = blockSlots(profile, size, operation);
          const rate = profile.writes[size].rate;
          const before = snapshot(stack, watched), start = elapsedWall();
          const result = await fixed(context, send, slots, size, {[operation]: rate}, slots.length * 1000 / rate);
          const after = snapshot(stack, watched);
          const database = databaseWindow(stack, before, after, start, elapsedWall());
          row[size]![operation] = {requests: result.requests, walBytes: database.wal.lsnBytes};
          accepted.push(...result.accepted.map(item => item.entry));
          record({round: row.round, block, operation, database});
        }
        await check(block, context, accepted);
      }
      for (const arm of order.sendImpact) {
        const block = `G3-${arm}` as const, context = await begin(block);
        const result = await impactArm(context, profile, arm === 'mixed', !smoke);
        row.impact![arm === 'mixed' ? 'mixed' : 'baseline'] = result.raw;
        await check(block, context, result.accepted);
      }
      record({round: row.round, block: 'G3', cpuChange: {
        app: cpuChange(row.impact?.baseline?.appCpu, row.impact?.mixed?.appCpu),
        db: cpuChange(row.impact?.baseline?.dbCpu, row.impact?.mixed?.dbCpu),
      }});
      for (const kind of ['maximum', 'expansion'] as const) for (const operation of order.writes) {
        const block = `G4a-${kind}-${operation}` as const, context = await begin(block);
        const result = await peakArm(context, profile, kind, operation, !smoke);
        row.peak![kind]![operation] = result.raw;
        await check(block, context, result.accepted);
      }
      const steady = await begin('G4b');
      const result = await steadyArm(steady, profile, !smoke);
      row.steady = result.raw;
      await check('G4b', steady, result.accepted);
      for (const arm of order.replay) {
        const block = `G6-${arm}` as const, context = await begin(block);
        const result = await replayArm(context, profile, arm === 'mixed', smoke);
        row.replay![arm] = result.raw;
        await check(block, context, result.accepted);
      }
      // Statement logging perturbs latency and WAL. Collect it on separately restored, report-only arms.
      for (const [block, size] of [['G1', 'typical'], ['G2', 'maximum']] as const) {
        for (const operation of rotate(['edit', 'delete'] as const, row.round - 1)) {
          const context = await begin(block, true);
          const watched = watchedRelations(stack);
          const slots = blockSlots(profile, size, operation, true);
          const rate = profile.writes[size].rate;
          const before = snapshot(stack, watched), start = elapsedWall();
          const result = await fixed(context, sender(context), slots, size, {[operation]: rate}, slots.length * 1000 / rate);
          const after = snapshot(stack, watched), end = elapsedWall();
          const database = databaseWindow(stack, before, after, start, end);
          const transactions = transactionTimes(logs(stack.db, start), operation);
          record({round: row.round, label: 'DIAGNOSTIC', block, operation, requests: result.requests, database,
            transactions, fullPageImages: exactFullPageImages(stack, before, after),
            complete: transactions.times.length === result.accepted.length});
        }
      }
    } finally {
      options.save(row);
    }
  }
}
