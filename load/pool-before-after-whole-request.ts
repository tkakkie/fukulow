import type { Step } from './throughput-summary.ts';

export const wholeRequestMetric = 'pool_whole_request_ms';
export const readerStartedMetric = 'pool_reader_started';

export const countNames = ['attempted','accepted','rejected429','rejected503','otherErrors','clientTimeouts','transportErrors'] as const;
type Outcome = Exclude<typeof countNames[number], 'attempted'>;
export function outcome(status: number, errorCode: number | undefined): Outcome {
  if (errorCode === 1050) return 'clientTimeouts'; // k6 HTTP request timeout; TCP dial timeouts use 1211.
  if (status >= 200 && status < 300) return 'accepted';
  if (status === 429) return 'rejected429';
  if (status === 503) return 'rejected503';
  return status === 0 ? 'transportErrors' : 'otherErrors';
}

export function wholeRequestMs(t: {blocked:number;connecting:number;tls_handshaking:number;duration:number}) {
  return t.blocked + t.connecting + t.tls_handshaking + t.duration;
}

export type Operation = 'send' | 'reader' | 'reads' | 'signin';
export type WholeRequest = { count:number; p50:number|null; p95:number|null; p99:number|null };
export type OperationMetrics = { planned:number; started:number|null; dropped:number; wholeRequestMs:WholeRequest };
export type StepMetrics = { rate:number; operations:Partial<Record<Operation,OperationMetrics>> };
export type FixedMetrics = { runId:string; steps:StepMetrics[]; readerDrainDrops:number };

type Metrics = Record<string,{values:Record<string,number>}>;
type LanePlan = {name:string;rate:number;seconds:number};
const readerDrop = (second:number) => `dropped_iterations{scenario:reader,pool_reader_second:${second}}`;

export function fixedThresholds(steps: Step[], lanes: LanePlan[], duration: number) {
  return Object.fromEntries([
    ...lanes.filter(l=>l.name!=='reader').map(l=>[`${wholeRequestMetric}{scenario:${l.name}}`,['max>=0']]),
    ...steps.flatMap(s=>[
      [`${wholeRequestMetric}{scenario:${s.name}_reader}`,['max>=0']],
      [`${readerStartedMetric}{scenario:${s.name}_reader}`,['count>=0']],
    ]),
    ...Array.from({length:duration},(_,i)=>[readerDrop(i),['count>=0']]),
  ]);
}

export function fixedMetrics(metrics: Metrics, steps: Step[], lanes: LanePlan[], duration: number, runId: string): FixedMetrics {
  const drops = Array.from({length:duration},(_,i)=>metrics[readerDrop(i)]?.values.count ?? 0);
  const dropSum = (xs: number[]) => xs.reduce((sum,n)=>sum+n,0);
  const rows = steps.map(step=>{
    const operations: StepMetrics['operations'] = {};
    for (const name of ['send','reads','signin','reader'] as const) {
      const laneName = `${step.name}_${name}`;
      const lane = lanes.find(l=>l.name===(name==='reader'?'reader':laneName));
      if (!lane) continue;
      const value = (metric:string, stat='count') => metrics[`${metric}{scenario:${laneName}}`]?.values[stat] ?? null;
      const count=value(wholeRequestMetric) ?? 0;
      operations[name] = {
        planned:lane.rate*step.seconds,
        started:value(name==='reader'?readerStartedMetric:'pool_attempted'),
        dropped:name==='reader' ? dropSum(drops.slice(step.startSeconds,step.startSeconds+step.seconds)) : value('dropped_iterations') ?? 0,
        wholeRequestMs:{count,p50:count?value(wholeRequestMetric,'med'):null,
          p95:count?value(wholeRequestMetric,'p(95)'):null,p99:count?value(wholeRequestMetric,'p(99)'):null},
      };
    }
    return {rate:step.rate,operations};
  });
  // No HTTP latency is assigned to drain arrivals. Reconcile their drops with the continuous total.
  const readerDrainDrops = drops.reduce((sum,n,i)=>steps.some(s=>i>=s.startSeconds&&i<s.startSeconds+s.seconds)?sum:sum+n,0);
  return {runId,steps:rows,readerDrainDrops};
}
