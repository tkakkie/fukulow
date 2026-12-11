import { splitPoolEvidence } from './dms-formal-pool-split.ts';
import { poolWindow, rejectedPoolEvidence, type PoolEvidence } from './dms-formal-pool-window.ts';
import { parseProductionPoolLine, poolLabels, type PoolSample } from './pool-stats-schema.ts';

export { occupancyEdges, parseProductionPoolLine, waitEdges, type PoolSample } from './pool-stats-schema.ts';
export type PoolRetention = { complete:boolean; startedAt:number; endedAt:number; reason?:string };

function poolLineReason(line: string, sample: PoolSample | undefined): string | undefined {
  if (/measure_(hold|pool)/.test(line)) return 'Rejected measure_hold/measure_pool instrumentation';
  if (!sample) return line.includes('pool_stats') ? 'Invalid pool_stats version, exact field set, types or timestamp' : undefined;
  if (sample.fields.coverage !== 'application_after_connect') return 'Unsupported coverage: '+sample.fields.coverage;
  if (sample.fields.uncovered_paths !== 'startup_connect,migration_commands') return 'Unsupported uncovered_paths: '+sample.fields.uncovered_paths;
}

function poolSamples(lines: string[], from: number, to: number, retention: PoolRetention | undefined, formal: boolean): PoolSample[] | string {
  if(!retention || retention.complete!==true)return 'Missing or incomplete app log retention manifest'+(retention?.reason?': '+retention.reason:'');
  if(retention.startedAt>from || retention.endedAt<to || !Number.isFinite(retention.startedAt) || !Number.isFinite(retention.endedAt))return 'App log capture does not cover measurement window';
  if(!Number.isFinite(from) || !Number.isFinite(to) || to<=from)return 'Invalid measurement window';
  const samples: PoolSample[] = [];
  let firstFailure: { reason: string; pool: PoolSample['pool'] } | undefined;
  for (const line of lines) {
    const sample = parseProductionPoolLine(line);
    if (!firstFailure) {
      const reason = poolLineReason(line, sample);
      if (reason) {
        if (!formal || !sample) return reason;
        // A general row's error needs its pool label only if the log is split.
        firstFailure = { reason, pool: sample.pool };
      }
    }
    if (sample) samples.push(sample);
  }
  if (firstFailure) {
    return samples.some(row => row.pool !== 'general')
      ? `${firstFailure.pool}: ${firstFailure.reason}` : firstFailure.reason;
  }
  return samples.length ? samples : 'Missing pool_stats lines';
}

export function productionPoolEvidence(lines:string[],from:number,to:number,retention?:PoolRetention): PoolEvidence {
  const samples = poolSamples(lines, from, to, retention, true);
  if (typeof samples === 'string') return rejectedPoolEvidence(samples);
  return samples.some(row => row.pool !== 'general')
    ? splitPoolEvidence(samples, from, to)
    : poolWindow(samples, from, to, true).result;
}

export function pilotPoolReasons(lines: string[], from: number, to: number, retention?: PoolRetention): string[] {
  const samples = poolSamples(lines, from, to, retention, false);
  if (typeof samples === 'string') return [samples];
  if (!samples.some(row => row.fields.version === 3)) return poolWindow(samples, from, to, true).result.reasons;
  if (samples.some(row => row.fields.version !== 3)) return ['Mixed pool_stats versions'];
  // The pilot checks evidence completeness. Apply the same collection checks
  // to each emitted stream; the acquisition minimum still covers the whole app.
  const results = poolLabels.map(pool => {
    const stream = samples.filter(row => row.pool === pool);
    const result = stream.length ? poolWindow(stream, from, to, false).result : rejectedPoolEvidence('Missing pool_stats lines');
    return { ...result, reasons: result.reasons.map(reason => `${pool}: ${reason}`) };
  });
  const reasons = results.flatMap(result => result.reasons);
  if (reasons.length) return reasons;
  return results.some(result => (result.window?.acquisitions ?? 0) > 0) ? [] : ['Zero acquisitions in measurement window'];
}
