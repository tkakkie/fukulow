// Stop signals for the two M1 cells.
import type { StallSend } from './revocation-holds-e6.ts';
import type { ServerLog, ServerPoolSample } from './revocation-holds-log.ts';
import type { stallReadouts } from './revocation-holds-m1-readouts.ts';
import type { M1Cell } from './revocation-holds-m1-plan.ts';

export type PoolStop = { rule: 'S1'; samples: ServerPoolSample[] };
export class M1PoolStopped extends Error {
  readonly stop: PoolStop;
  readouts?: ReturnType<typeof stallReadouts>;
  constructor(stop: PoolStop) {
    super('S1: all 20 pool connections in use for three consecutive samples');
    this.stop = stop;
  }
}

export function poolStopMonitor(offsetBoundsMs: [number, number] | undefined, stop: (result: PoolStop) => void) {
  let from = Infinity, to = Infinity;
  let streak: ServerPoolSample[] = [];
  let stopped = false;
  return {
    open: (gateOn: number) => { from = gateOn; },
    closeAt: (holdsEnd: number) => { to = holdsEnd; },
    sample(sample: ServerPoolSample) {
      if (stopped) return;
      const { wallMs, fields } = sample;
      if (!offsetBoundsMs || wallMs === undefined || wallMs + offsetBoundsMs[0] < from ||
          wallMs + offsetBoundsMs[1] > to || fields.in_use !== 20 || !Number.isSafeInteger(fields.sample_sequence)) {
        streak = [];
        return;
      }
      const prev = streak.at(-1);
      if (prev && fields.sample_sequence !== prev.fields.sample_sequence + 1) streak = [];
      streak.push(sample);
      if (streak.length === 3) {
        stopped = true;
        stop({ rule: 'S1', samples: streak });
      }
    },
  };
}

const SEND_BASELINE = { H2048: 0, Hcap: 3 } satisfies Record<M1Cell, number>;

export function sendAdmission(cell: M1Cell, log: Pick<ServerLog, 'metrics' | 'admissionRejected'>,
                              sends: readonly StallSend[], wallOffsetBoundsMs?: [number, number]) {
  const lastSettled = Math.max(...sends.map(send => send.endedAt));
  const finalMetrics = sends.length > 0 && wallOffsetBoundsMs
    ? log.metrics.findLast(m => m.wallMs !== undefined && m.wallMs + wallOffsetBoundsMs[0] > lastSettled)
    : undefined;
  const byKind = finalMetrics
    ? Object.fromEntries([...log.admissionRejected].filter(([kind]) => kind.startsWith('send_')))
    : { send_channel: sends.filter(send => send.status === 503 && send.error === 'send admission unavailable').length };
  const total = Object.values(byKind).reduce((sum, count) => sum + count, 0);
  const baseline = SEND_BASELINE[cell];
  return {
    source: finalMetrics ? 'metrics' as const : 'client stall sends' as const,
    finalMetrics, lastSettled: sends.length ? lastSettled : null, byKind, total, baseline, aboveBaseline: total > baseline,
  };
}
export type SendAdmission = ReturnType<typeof sendAdmission>;
