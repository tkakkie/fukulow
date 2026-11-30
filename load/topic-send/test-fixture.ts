import type { Arm, Cell, Rate } from './plan.ts';
import { admissionCode, validity, type Lane, type Result, type Sample } from './validity.ts';

export function lane(accepted = 7500, p95 = 10): Lane {
  return { offered: accepted, accepted, attempted: accepted, dropped: 0, clientTimeouts: 0,
    p50: 1, p95, p99: p95 * 2, responses: [{ status: 201, error: '', count: accepted }] };
}

export function sample(): Sample {
  return { send: lane(), channels: lane(30_000), topics: lane(2500), reader: lane(120),
    readRates: { channels: 30000, reader: 120 }, channelQueueFull: 0, serverRejected: 0, timed201: 7500,
    edges: [{ inFlight: 1, queued: 0, held: 1 }, { inFlight: 1, queued: 0, held: 1 }],
    drain: { client: 0, tagged: 0, queued: 0, held: 0 }, hookConfirmed: true, vuCeiling: false,
    slotP50: 1, slotP95: 2, dbCpuPerSend: 0.002 };
}

export const cell = (arm: Arm, rate: Rate = 'S1', round = 1): Cell => ({ rate, round, arm, image: 'timed' });
export function result(arm: Arm, round: number, measured = sample(), rate: Rate = 'S1'): Result {
  const spec = cell(arm, rate, round);
  return { cell: spec, reasons: validity(spec, measured), sample: measured };
}

export function rejection() {
  const s = sample();
  s.send.accepted--;
  s.timed201--;
  s.serverRejected++;
  s.channelQueueFull++;
  s.send.responses[0].count--;
  s.send.responses.push({ status: 503, error: admissionCode, count: 1 });
  return s;
}

export function drop() {
  const s = sample();
  s.send.accepted--;
  s.send.attempted--;
  s.send.dropped++;
  s.send.responses[0].count--;
  s.timed201--;
  return s;
}
