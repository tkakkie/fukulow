export const sqlTimers = {
  begin: 'BEGIN',
  organization_context: 'Organization context',
  visibility: 'Visibility',
  history_generation: 'History generation',
  existing_key: 'Existing key',
  dm_check: 'DM check',
  channel_lock: 'Channel lock',
  member_lock: 'Member lock',
  grant_lock: 'Grant lock',
  commit_barrier: 'Exclusive Channel barrier',
  sequence: 'Sequence allocation',
  message_insert: 'Message insert',
  search_insert: 'Search term insert',
  mention_insert: 'Mention insert',
  mention_lookup: 'Mention identity lookup',
  commit: 'COMMIT',
} as const;

export const workerTimers = ['normalisation', 'search_extraction', 'mention_extraction'] as const;
export const sqlTimerNames = Object.keys(sqlTimers) as (keyof typeof sqlTimers)[];
export const timingNames = [
  'channel_wait', 'channel_hold', 'preparation', ...workerTimers, 'global_wait', 'global_hold',
  'writer_checkout', ...sqlTimerNames,
] as const;
export type TimingName = typeof timingNames[number];
export type Interval = [start: number, end: number];
export type SendTiming = {
  id: string;
  origin_ms: number;
  status: number;
  request: Interval;
  fresh: boolean;
  phases: [TimingName, ...Interval][];
};

const event = 'send_breakdown_1321';
const names = new Set<string>(timingNames);
const natural = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function interval(value: unknown): value is Interval {
  return Array.isArray(value) && value.length === 2 && natural(value[0]) && natural(value[1]) && value[0] <= value[1];
}

function timing(raw: unknown): raw is SendTiming {
  if (!raw || typeof raw !== 'object') return false;
  const { id, origin_ms, status, request, fresh, phases } = raw as Partial<SendTiming>;
  return typeof id === 'string' && /^D-100-r1-(baseline|move)-send-\d{1,16}$/.test(id) && natural(origin_ms) &&
    natural(status) && (status === 0 || (status >= 100 && status <= 599)) && typeof fresh === 'boolean' &&
    interval(request) && Array.isArray(phases) && phases.every(row => Array.isArray(row) && row.length === 3 &&
      names.has(row[0]) && interval(row.slice(1)) && row[1] >= request[0]);
}

export function sendTimingRecords(lines: readonly string[]) {
  const records: SendTiming[] = [];
  let invalid = 0;
  for (const line of lines) {
    if (!line.includes(event)) continue;
    try {
      const fields = JSON.parse(line)?.fields;
      if (fields?.event !== event) continue;
      const record: unknown = JSON.parse(fields.record);
      if (!timing(record)) throw new Error('Invalid Send timing record');
      records.push(record);
    } catch {
      invalid++;
    }
  }
  return { records, invalid };
}
