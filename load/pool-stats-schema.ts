export const waitEdges = [100,500,1000,5000,10000,25000,50000,100000,500000,1000000,5000000];
export const occupancyEdges = [0,1,2,4,8,16,24,32,48,64,100];
export const waits = waitEdges.map(edge=>`wait_le_${edge}_us`);
export const occupancy = occupancyEdges.map(edge=>`occupancy_le_${edge}`);
export const outcomes = ['success','timeout','closed','io','database','other','cancelled'].map(name=>`acquire_${name}`);
export const counters = [...waits,'wait_count',...occupancy,'occupancy_count',...outcomes];
const numeric = ['version','interval_ms','sample_sequence','sample_elapsed_ms','in_use','idle','waiting',...counters];
const v1 = ['event', 'coverage', 'uncovered_paths', ...numeric].sort().join(',');
const peakNumbers = ['checkout_in_use', 'checkout_in_use_peak', 'acquire_in_flight_peak', 'sample_started_unix_ms'];
const v2 = [...v1.split(','), ...peakNumbers, 'peak_counts_valid', 'watermark_bins_json'].sort().join(',');
export const nonnegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export type PoolSample = { at:number; fields:Record<string, number | string | boolean> };
// Docker --timestamps adds an RFC3339 prefix. The JSON timestamp is the app's
// wall clock; elapsed_ms and sequence independently guard cadence and restarts.
export function parseProductionPoolLine(line:string):PoolSample|undefined {
  try {
    const row=JSON.parse(line.replace(/^\S+\s+(?=\{)/,''));
    const f=row.fields;
    if (f?.event !== 'pool_stats') return;
    const expected = f.version === 1 ? v1 : f.version === 2 ? v2 : undefined;
    if (Object.keys(f).sort().join(',') !== expected) return;
    if (f.version === 2 && (!peakNumbers.every(key => nonnegativeInteger(f[key])) ||
      typeof f.peak_counts_valid !== 'boolean' || typeof f.watermark_bins_json !== 'string')) return;
    if(!numeric.every(key => nonnegativeInteger(f[key])) || !['coverage','uncovered_paths'].every(key=>typeof f[key]==='string'))return;
    if(typeof row.timestamp!=='string' || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(row.timestamp))return;
    const at=Date.parse(row.timestamp);
    if(!Number.isFinite(at) || f.interval_ms!==1000 || f.sample_sequence<1)return;
    return {at,fields:f};
  } catch { return; }
}

/** Legacy load readers use numeric supersets from aggregate log fields. */
export function numericLogFields(fields: Record<string, unknown>): Record<string, number> {
  return Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
}
