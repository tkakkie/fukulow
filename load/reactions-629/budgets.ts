import { isDeepStrictEqual } from 'node:util';
import type { ProtocolSteps } from './protocol-log.ts';
import { config, type Arm } from './config.ts';

type P95 = { readonly p95: number };
type PageCost = P95 & { readonly buffersPerPage: number };
type CreationCost = P95 & { readonly p50: number; readonly statementsPerPage: number };
type CellComparison =
  | { readonly cell: 'a'; readonly A: CreationCost; readonly B: CreationCost; readonly protocolRequests?: Record<Arm, readonly ProtocolSteps[] | null> }
  | { readonly cell: 'b' | 'c' | 'f'; readonly A: P95; readonly B: P95 }
  | { readonly cell: 'd'; readonly reactors200: PageCost; readonly reactors2000: PageCost; readonly reactors20000: PageCost }
  | { readonly cell: 'e'; readonly hot: PageCost; readonly distinct: PageCost };

type EveryCell = {
  readonly timelineP95Ms: number;
  readonly timelineReaders: number;
  readonly http5xx: number;
  readonly maxReactionEventBytes: number;
};

export function judgeBudgets(comparison: CellComparison, evidence: EveryCell) {
  const budgets = config.replay.budgets;
  const missing: string[] = [];
  const failed: string[] = [];
  let invalid = false;
  const check = (metric: string, actual: number, limit: number) => {
    if (![actual, limit].every(value => Number.isFinite(value) && value >= 0)) missing.push(metric);
    else if (actual > limit) failed.push(metric);
  };
  const relative = (metric: string, actual: number, baseline: number, percent: number) => {
    if (!(baseline > 0)) missing.push(metric);
    else check(metric, actual, baseline * (percent / 100));
  };

  if (evidence.timelineReaders !== budgets.every.timelineReaders) missing.push('timeline reader count');
  check('timeline p95', evidence.timelineP95Ms, budgets.every.timelineP95Ms);
  check('5xx', evidence.http5xx, budgets.every.http5xx);
  check('Reaction event bytes', evidence.maxReactionEventBytes, budgets.every.reactionEventBytes);

  switch (comparison.cell) {
    case 'a': {
      const { A, B } = comparison;
      relative('p50', A.p50, B.p50, budgets.a.p50PercentOfB);
      relative('p95', A.p95, B.p95, budgets.a.p95PercentOfB);
      if (![A.statementsPerPage, B.statementsPerPage].every(value => Number.isSafeInteger(value) && value > 0))
        missing.push('statementsPerPage');
      else if (A.statementsPerPage !== B.statementsPerPage) failed.push('statementsPerPage');
      const counts = comparison.protocolRequests;
      if (counts?.A?.length !== config.replay.timedRequestsPerBlock ||
          counts.B?.length !== config.replay.timedRequestsPerBlock) missing.push('protocolStepsPerRequest');
      else if (!isDeepStrictEqual(counts.A, counts.B)) {
        failed.push('protocolStepsPerRequest');
        invalid = true;
      }
      break;
    }
    case 'b':
    case 'c':
    case 'f':
      relative('p95', comparison.A.p95, comparison.B.p95, budgets[comparison.cell].p95PercentOfB);
      break;
    case 'd': {
      const { reactors200, reactors2000, reactors20000 } = comparison;
      check('2,000-reactor p95', reactors2000.p95, Number.MAX_VALUE);
      check('2,000-reactor buffers', reactors2000.buffersPerPage, Number.MAX_VALUE);
      relative('p95', reactors20000.p95, reactors200.p95, budgets.d.p95PercentOf200);
      relative('buffers per page', reactors20000.buffersPerPage, reactors200.buffersPerPage, budgets.d.buffersPercentOf200);
      break;
    }
    case 'e':
      relative('p95', comparison.hot.p95, comparison.distinct.p95, budgets.e.p95PercentOfC);
      relative('buffers per page', comparison.hot.buffersPerPage, comparison.distinct.buffersPerPage, budgets.e.buffersPercentOfC);
      break;
  }
  return { status: invalid || missing.length ? 'INVALID' as const : failed.length ? 'FAIL' as const : 'PASS' as const, missing, failed };
}
