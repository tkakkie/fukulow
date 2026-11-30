import { setTimeout as sleep } from 'node:timers/promises';
import { seconds } from './plan.ts';

export type Boundaries = { warmStart: number; warmEnd: number; restart: number; start: number; end: number; drain: number };
export async function cellWindow<T>(o: {
  warm(start: number, end: number): void;
  quiesce(warmEnd: number, deadline: number): Promise<void>;
  checkpoint(): void;
  rewarm(edges: Boundaries): void;
  arm(edges: Boundaries): Promise<void>;
  sample(edges: Boundaries): Promise<T>;
  finish(edges: Boundaries, sample: T): Promise<void>;
  now?: () => number;
  wait?: (at: number) => Promise<void>;
  signal: AbortSignal;
}) {
  const now = o.now ?? Date.now;
  // All actors share the host's epoch clock. The server converts the bounds
  // to its monotonic clock when it arms.
  const wait = o.wait ?? (async (at: number) => {
    while (now() < at) await sleep(at - now(), undefined, { signal: o.signal });
  });
  const warmStart = now(), warmEnd = warmStart + seconds.warm * 1000;
  o.warm(warmStart, warmEnd);
  await wait(warmEnd);
  await o.quiesce(warmEnd, warmEnd + seconds.quiesce * 1000);
  o.checkpoint();
  const restart = now(), start = restart + seconds.rewarm * 1000;
  const end = start + seconds.window * 1000, drain = end + seconds.drain * 1000;
  const edges = { warmStart, warmEnd, restart, start, end, drain };
  o.rewarm(edges);
  await o.arm(edges);
  const sample = await o.sample(edges);
  await wait(drain);
  await o.finish(edges, sample);
  return edges;
}
