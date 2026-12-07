export const refusalLanes = ['send','reads','signin','reader'] as const;
export type RefusalLane = typeof refusalLanes[number];
export type RefusalsPerSecond = {second:number;byLane:Partial<Record<RefusalLane,number>>}[];

export const refusalMetricName = (lane: RefusalLane) => `pool_refusal_${lane}`;
export const refusalSubmetric = (lane: RefusalLane, second: number) => `${refusalMetricName(lane)}{second:${second}}`;
export const refusalSecond = (elapsedMs: number, lastSecond: number) => Math.min(Math.floor(elapsedMs/1000),lastSecond+1);

export function refusalThresholds(lastSecond: number) {
  // Register tagged counters in the summary without imposing an acceptance gate.
  return Object.fromEntries(refusalLanes.flatMap(lane => Array.from({length:lastSecond+1},(_,second) =>
    [refusalSubmetric(lane,second),['count>=0']])));
}

export function refusalsBySecond(metrics: Record<string,{values:Record<string,number>}>, lastSecond: number) {
  const perSecond: RefusalsPerSecond = [];
  const totals = {send:0,reads:0,signin:0,reader:0};
  for (let second=0; second<=lastSecond; second++) {
    const byLane: RefusalsPerSecond[number]['byLane'] = {};
    for (const lane of refusalLanes) {
      const count = metrics[refusalSubmetric(lane,second)]?.values.count ?? 0;
      if (!Number.isSafeInteger(count) || count<0) return;
      if (count>0) {
        byLane[lane] = count;
        totals[lane] += count;
      }
    }
    if (Object.keys(byLane).length) perSecond.push({second,byLane});
  }
  // A late completion outside the registered buckets makes the series incomplete.
  if (refusalLanes.every(lane => totals[lane]===(metrics[refusalMetricName(lane)]?.values.count ?? 0))) return perSecond;
}
