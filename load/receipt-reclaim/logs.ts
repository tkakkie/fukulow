export type PurgeEvent = { kind: 'boundary' | 'warning' | 'overrun' | 'ready'; atUs: number; operation?: string };

export function timestampUs(timestamp: string): number {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z$/.exec(timestamp);
  if (!match) throw new Error('Missing or invalid server log timestamp');
  const micros = Date.parse(`${match[1]}Z`) * 1000 + Number((match[2] ?? '').padEnd(6, '0').slice(0, 6));
  if (!Number.isSafeInteger(micros)) throw new Error('Invalid server log timestamp');
  return micros;
}

export function purgeEvent(line: string): PurgeEvent | string | null {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return line;
  }
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return line;
  const { timestamp, level, target, fields } = entry;
  if (fields?.event === 'receipt_discovery_sweep' && target === 'fukulow_receipt_purge_measurement' && level === 'TRACE')
    return { kind: 'boundary', atUs: timestampUs(timestamp) };
  if (target !== 'fukulow') return null;
  if (fields?.event === 'server_listening' && level === 'INFO')
    return { kind: 'ready', atUs: timestampUs(timestamp) };
  if (level !== 'WARN') return null;
  if (fields?.event === 'database_failure' && ['operation_receipts_discovery', 'operation_receipts_expiry'].includes(fields.operation))
    return { kind: 'warning', atUs: timestampUs(timestamp), operation: fields.operation };
  if (fields?.event === 'receipt_purge_batch_timeout')
    return { kind: 'overrun', atUs: timestampUs(timestamp) };
  return null;
}

export function events(log: string, nonJsonLines: string[]): PurgeEvent[] {
  const lines = log.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const events: PurgeEvent[] = [];
  for (const line of lines) {
    const event = purgeEvent(line);
    if (typeof event === 'string') nonJsonLines.push(event);
    else if (event) events.push(event);
  }
  return events;
}

export function purgeDurations(log: string, startUs: number, endUs: number): number[] {
  const durations: number[] = [];
  for (const line of log.split('\n')) {
    const match = /^(\S+ \S+) UTC .*duration: ([\d.]+) ms\s+execute [^:]+: WITH expired AS MATERIALIZED .*DELETE FROM operation_receipts r USING expired e/.exec(line);
    if (!match) continue;
    const atUs = timestampUs(match[1].replace(' ', 'T') + 'Z');
    if (atUs >= startUs && atUs < endUs) durations.push(Number(match[2]));
  }
  return durations.sort((a, b) => a - b);
}
