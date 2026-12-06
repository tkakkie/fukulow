import { judgeBudgets } from './budgets.ts';
import { config, type Arm, type Cell, type Surface } from './config.ts';
import { judgeLatency } from './latency.ts';
import { observedStatementsPerPage, poolStatementBuffers } from './statement-bracket.ts';
import type { ProtocolSteps } from './protocol-log.ts';
import type { BlockResult } from './timed-block.ts';
import type { HostEvidence } from './quiet-wait.ts';

export type Result = {
  cell: Cell; reactors: number; label: string; surface: Surface; blocks: Record<Arm, BlockResult[]>;
  timelineP95Ms: number;
  protocolRequests?: Record<Arm, readonly ProtocolSteps[] | null>;
};

export function quietWaitEntry(hostEvidenceFile: string, { before, quietWait }: HostEvidence) {
  return { hostEvidenceFile, ...quietWait, busiestForeignProcesses: before.filter(sample => !sample.quiet)
    .map(sample => ({ at: sample.at, process: sample.busiestForeignProcesses[0] ?? null })) };
}

export function summarizeQuietWaits(entries: readonly ReturnType<typeof quietWaitEntry>[]) {
  return {
    count: entries.length,
    totalMs: entries.reduce((total, entry) => total + entry.durationMs, 0),
    maxMs: entries.reduce((max, entry) => Math.max(max, entry.durationMs), 0),
    entries,
  };
}

export function replayResults(results: readonly Result[]) {
  const summaries = results.map(row => {
    const blocks = [...row.blocks.B, ...row.blocks.A];
    const samples = (arm: Arm) => row.blocks[arm].map(block => block.samples.map(sample => sample.ms ?? NaN));
    const latency = judgeLatency(samples('B'), samples('A'));
    const costs = (arm: Arm) => {
      const statements = row.blocks[arm].map(block => block.statements);
      return {
        p50: latency.arms?.[arm].p50 ?? NaN, p95: latency.arms?.[arm].p95 ?? NaN,
        buffersPerPage: poolStatementBuffers(statements) ?? NaN,
        statementsPerPage: observedStatementsPerPage(statements) ?? NaN,
      };
    };
    const status = latency.status === 'INVALID' || blocks.some(block =>
      block.maintenance.status !== 'PASS' || block.requests.status !== 'PASS' || block.statements.status !== 'PASS') ? 'INVALID' : 'VALID';
    return { cell: row.cell, reactors: row.reactors, label: row.label, surface: row.surface,
      latency, status, protocolRequests: row.protocolRequests, A: costs('A'), B: costs('B'),
      evidence: {
        timelineP95Ms: row.timelineP95Ms, timelineReaders: config.replay.readers,
        http5xx: blocks.flatMap(block => block.samples).filter(({ outcome }) =>
          outcome && 'status' in outcome && outcome.status >= 500).length,
        maxReactionEventBytes: blocks.reduce((max, block) =>
          block.samples.reduce((value, sample) => sample.positions?.reduce((n, event) => Math.max(n, event.bytes), value) ?? value, max), 0),
      } };
  });

  return summaries.map(row => {
    const { A, B, cell, reactors, label, surface, evidence } = row;
    const find = (other: Cell, count: number) => summaries.find(value =>
      value.cell === other && value.reactors === count && value.label === label && value.surface === surface);
    const baselineLabel = cell === 'a' ? label : label + '-recent';
    const baseline = summaries.find(value => value.cell === 'a' && value.label === baselineLabel && value.surface === surface);
    const expandedB = cell !== 'a' && baseline?.status === 'VALID' && row.status === 'VALID' ?
      { p95Ms: B.p95, reference: baselineLabel, referenceP95Ms: baseline.B.p95 } : null;
    const invalid = { status: 'INVALID' as const, missing: ['valid matched blocks'], failed: [] };
    const verdict = (() => {
      if (row.status !== 'VALID') return invalid;
      if (cell === 'e') {
        const distinct = find('c', config.replay.cells.c.reactors);
        return distinct?.status === 'VALID' ? judgeBudgets({ cell, hot: A, distinct: distinct.A }, evidence) : invalid;
      }
      if (cell === 'd') {
        const points = config.replay.cells.d.reactors.map(count => find('d', count));
        const [small, medium, large] = points;
        return small?.status === 'VALID' && medium?.status === 'VALID' && large?.status === 'VALID'
          ? judgeBudgets({ cell, reactors200: small.A, reactors2000: medium.A, reactors20000: large.A }, evidence) : invalid;
      }
      if (cell === 'a') return judgeBudgets({ cell, A, B, protocolRequests: row.protocolRequests }, evidence);
      return judgeBudgets({ cell, A, B }, evidence);
    })();
    return { cell, reactors, label, surface, evidence, A, B, latency: row.latency, expandedB, verdict };
  });
}
