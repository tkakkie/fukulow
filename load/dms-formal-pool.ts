import { splitPoolEvidence } from './dms-formal-pool-split.ts';
import { poolWindow, rejectedPoolEvidence, type PoolEvidence } from './dms-formal-pool-window.ts';
import { isPoolLayout, type PoolLayout } from './dms-formal-pool-layout.ts';
import { parseProductionPoolLine, poolLabels, type PoolSample } from './pool-stats-schema.ts';

export { occupancyEdges, parseProductionPoolLine, waitEdges, type PoolSample } from './pool-stats-schema.ts';
export type PoolRetention = { complete:boolean; startedAt:number; endedAt:number; reason?:string };

function poolLineReason(line: string, sample: PoolSample | undefined): string | undefined {
  if (/measure_(hold|pool)/.test(line)) return 'Rejected measure_hold/measure_pool instrumentation';
  if (!sample) return line.includes('pool_stats') ? 'Invalid pool_stats version, exact field set, types or timestamp' : undefined;
  if (sample.fields.coverage !== 'application_after_connect') return 'Unsupported coverage: '+sample.fields.coverage;
  if (sample.fields.uncovered_paths !== 'startup_connect,migration_commands') return 'Unsupported uncovered_paths: '+sample.fields.uncovered_paths;
}

function poolSamples(lines: string[], from: number, to: number, retention: PoolRetention | undefined, namePools: boolean): PoolSample[] | string {
  if(!retention || retention.complete!==true)return 'Missing or incomplete app log retention manifest'+(retention?.reason?': '+retention.reason:'');
  if(retention.startedAt>from || retention.endedAt<to || !Number.isFinite(retention.startedAt) || !Number.isFinite(retention.endedAt))return 'App log capture does not cover measurement window';
  if(!Number.isFinite(from) || !Number.isFinite(to) || to<=from)return 'Invalid measurement window';
  const samples: PoolSample[] = [];
  for (const line of lines) {
    const sample = parseProductionPoolLine(line);
    const reason = poolLineReason(line, sample);
    if (reason) return namePools && sample ? `${sample.pool}: ${reason}` : reason;
    if (sample) samples.push(sample);
  }
  return samples.length ? samples : 'Missing pool_stats lines';
}

export function productionPoolEvidence(lines: string[], from: number, to: number, expectedLayout: PoolLayout | undefined,
  retention?: PoolRetention): PoolEvidence {
  const samples = poolSamples(lines, from, to, retention, expectedLayout === 'split');
  if (typeof samples === 'string') return rejectedPoolEvidence(samples);
  if (!isPoolLayout(expectedLayout)) return rejectedPoolEvidence('Missing or invalid expected pool layout');
  if (expectedLayout === 'split') return splitPoolEvidence(samples, from, to);
  const unexpected = samples.find(row => row.pool !== 'general');
  if (unexpected) return rejectedPoolEvidence(`${unexpected.pool}: Unexpected stream for single pool layout`);
  return poolWindow(samples, from, to, { requireAcquisitions: true, validateHistograms: true }).result;
}

export function pilotPoolReasons(lines: string[], from: number, to: number, expectedLayout: PoolLayout | undefined,
  retention?: PoolRetention): string[] {
  const samples = poolSamples(lines, from, to, retention, false);
  if (typeof samples === 'string') return [samples];
  if (!isPoolLayout(expectedLayout)) return ['Missing or invalid expected pool layout'];
  if (expectedLayout === 'single') {
    const unexpected = samples.find(row => row.pool !== 'general');
    if (unexpected) return [`${unexpected.pool}: Unexpected stream for single pool layout`];
    return poolWindow(samples, from, to, { requireAcquisitions: true, validateHistograms: false }).result.reasons;
  }
  if (samples.some(row => row.fields.version !== 3)) {
    return [samples.some(row => row.fields.version === 3) ? 'Mixed pool_stats versions' : 'Split pool layout requires v3 pool_stats'];
  }
  // The pilot checks evidence completeness. Apply the same collection checks
  // to each emitted stream; the acquisition minimum still covers the whole app.
  const results = poolLabels.map(pool => {
    const stream = samples.filter(row => row.pool === pool);
    const result = stream.length ? poolWindow(stream, from, to, { requireAcquisitions: false, validateHistograms: false }).result
      : rejectedPoolEvidence('Missing pool_stats lines');
    return { ...result, reasons: result.reasons.map(reason => `${pool}: ${reason}`) };
  });
  const reasons = results.flatMap(result => result.reasons);
  if (reasons.length) return reasons;
  return results.some(result => (result.window?.acquisitions ?? 0) > 0) ? [] : ['Zero acquisitions in measurement window'];
}
