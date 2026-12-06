import { nearestRank } from '../harness-core/nearest-rank.ts';
import { config, type Arm } from './config.ts';
import type { WriteSamples } from './write-workload.ts';

const { latencyBudgets, durationSeconds, sendsPerSecond, reactionsPerSecond } = config.reclaim;
const percentiles = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { p95: nearestRank(sorted, 0.95)!, p99: nearestRank(sorted, 0.99)! };
};

export function judgeWriteLatency(samples: Partial<Record<Arm, WriteSamples>>) {
  const { A, B } = samples;
  for (const [arm, evidence] of [['A', A], ['B', B]] as const) {
    const sends = durationSeconds * sendsPerSecond;
    const reactions = arm === 'A' ? durationSeconds * reactionsPerSecond : 0;
    const complete = (values: number[] | undefined, count: number) =>
      values?.length === count && values.every(ms => Number.isFinite(ms) && ms >= 0);
    if (!evidence || evidence.issued.send !== sends || evidence.issued.reaction !== reactions ||
        Object.keys(evidence.faults).length ||
        !complete(evidence.sendAckMs, sends) || !complete(evidence.sendToPeerMs, sends) ||
        !complete(evidence.reactionResponseMs, reactions) || !complete(evidence.reactionToSubscriberMs, reactions)) {
      return { status: 'INVALID' as const, reason: `Missing or incomplete write latency evidence for arm ${arm}` };
    }
  }
  const baseline = { sendAckMs: percentiles(B!.sendAckMs), sendToPeerMs: percentiles(B!.sendToPeerMs) };
  const candidate = {
    sendAckMs: percentiles(A!.sendAckMs), sendToPeerMs: percentiles(A!.sendToPeerMs),
    reactionResponseMs: percentiles(A!.reactionResponseMs), reactionToSubscriberMs: percentiles(A!.reactionToSubscriberMs),
  };
  const failures: string[] = [];
  for (const metric of ['sendAckMs', 'sendToPeerMs', 'reactionResponseMs', 'reactionToSubscriberMs'] as const) {
    for (const quantile of ['p95', 'p99'] as const) {
      if (candidate[metric][quantile] > latencyBudgets[metric][quantile]) failures.push(`${metric} ${quantile} absolute`);
      if (metric === 'sendAckMs' || metric === 'sendToPeerMs') {
        const limit = baseline[metric][quantile] * (1 + latencyBudgets.sendMaxRegressionPercent / 100);
        if (candidate[metric][quantile] > limit) failures.push(`${metric} ${quantile} regression`);
      }
    }
  }
  return { status: failures.length ? 'FAIL' as const : 'PASS' as const, baseline, candidate, failures };
}
