import { snapshot } from '../slice5/stack.ts';
import { databaseWindow, elapsedWall, exactFullPageImages, logs, transactionTimes, watchedRelations } from './diagnostics.ts';
import { rotate } from './plan.ts';
import { diagnosticError, diagnosticSql, withDiagnosticWal } from './wal-retention.ts';
import { blockSlots, type Scale } from './workload.ts';
import { fixed, sender, type Context } from './write-load.ts';

const blocks = [['G1', 'typical'], ['G2', 'maximum']] as const;
type Block = typeof blocks[number][0];
type Size = typeof blocks[number][1];
type Mutation = 'edit' | 'delete';

export async function collectDiagnosticArm(context: Context, profile: Scale, size: Size, operation: Mutation) {
  const {stack, signal} = context;
  const watched = watchedRelations(stack);
  const slots = blockSlots(profile, size, operation, true);
  const rate = profile.writes[size].rate;
  const {before, after, start, end, result, images} = await withDiagnosticWal(stack.db, signal, async (armSignal, beforeInspection) => {
    const arm = {...context, signal: armSignal};
    const before = snapshot(stack, watched), start = elapsedWall();
    const result = await fixed(arm, sender(arm), slots, size, {[operation]: rate}, slots.length * 1000 / rate);
    const after = snapshot(stack, watched), end = elapsedWall();
    await beforeInspection();
    const images = await exactFullPageImages(before.lsn, after.lsn, sql => diagnosticSql(stack.db, sql, armSignal, 120_000));
    return {before, after, start, end, result, images};
  });
  let database: ReturnType<typeof databaseWindow> | undefined;
  let transactions: ReturnType<typeof transactionTimes> | undefined;
  let error: string | undefined;
  try {
    const log = logs(stack.db, start);
    transactions = transactionTimes(log, operation);
    database = databaseWindow(stack, before, after, start, end, () => log);
    if (transactions.times.length !== result.accepted.length)
      error = `Found ${transactions.times.length} logged transactions for ${result.accepted.length} accepted writes`;
  } catch (cause) { error = diagnosticError(cause); }
  return {requests: result.requests, database, transactions, ...images, complete: !error && images.fullPageImages !== null, error};
}

type Evidence = {fullPageImages: {count: number; bytes: number} | null; fullPageImagesReason?: string; complete: boolean; error?: string};

export async function runDiagnosticArms(round: number, signal: AbortSignal, record: (row: object) => void,
  collect: (block: Block, size: Size, operation: Mutation) => Promise<Evidence>, endSwap: () => Promise<void>) {
  const failed = (error: unknown) => {
    const reason = diagnosticError(error);
    return {fullPageImages: null, fullPageImagesReason: reason, complete: false, error: reason};
  };
  for (const [block, size] of blocks) for (const operation of rotate(['edit', 'delete'] as const, round - 1)) {
    signal.throwIfAborted();
    let evidence: Evidence;
    try { evidence = await collect(block, size, operation); }
    catch (error) { evidence = failed(error); }
    try { await endSwap(); }
    catch (error) {
      const reason = diagnosticError(error);
      evidence = {...evidence, complete: false, error: [evidence.error, reason].filter(Boolean).join('. ')};
    }
    record({round, label: 'DIAGNOSTIC', block, operation, ...evidence});
    signal.throwIfAborted();
  }
}
