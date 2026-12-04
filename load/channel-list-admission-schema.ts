import { nonnegativeInteger, waits } from './pool-stats-schema.ts';

const numeric = [
  'version', 'interval_ms', 'sample_sequence', 'sample_elapsed_ms',
  'running_peak', 'waiting_peak', 'admitted_immediate', 'admitted_after_wait',
  'cancelled_waiters', 'granted_then_dropped', 'expired', 'wait_count',
] as const;
const expected = ['event', ...numeric, ...waits].sort().join(',');
const waitFields = [...waits, 'wait_count'];

type Fields = Record<(typeof numeric)[number], number> &
  Partial<Record<`wait_le_${number}_us`, number>> & { event: 'channel_list_admission' };
export type ChannelListAdmissionSample = { at: number; fields: Fields };

export function parseChannelListAdmissionLine(line: string): ChannelListAdmissionSample | undefined {
  try {
    const row = JSON.parse(line.replace(/^\S+\s+(?=\{)/, ''));
    const fields = row?.fields;
    if (fields?.event !== 'channel_list_admission' || fields.version !== 1 ||
        Object.keys(fields).sort().join(',') !== expected ||
        ![...numeric, ...waits].every(key => nonnegativeInteger(fields[key])) ||
        fields.interval_ms !== 1000 || fields.sample_sequence < 1 ||
        waitFields.some((key, index) => index > 0 && fields[key] < fields[waitFields[index - 1]])) return;
    if (typeof row.timestamp !== 'string' || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(row.timestamp)) return;
    const at = Date.parse(row.timestamp);
    if (Number.isFinite(at)) return { at, fields };
  } catch { return; }
}
