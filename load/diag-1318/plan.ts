// Frozen before collecting any Stage W results. The rate orders mirror one another.
export const seed = 131820261207;
export const rates = [50, 250] as const;
export type Rate = typeof rates[number];
export const seconds = {50: 3600, 250: 1200} as const;
export const sampleSeconds = 10;
export const drainSeconds = 10;
export const targetTerms = 297;
export const termsTolerance = 0.10;
export const channelCount = 200;
export const arms = {
  D0: {},
  D1a: {autovacuum_vacuum_insert_scale_factor: 0, autovacuum_vacuum_insert_threshold: 1_000_000},
  D1b: {autovacuum_vacuum_insert_scale_factor: 0, autovacuum_vacuum_insert_threshold: 4_000_000},
  D2: {autovacuum_vacuum_insert_scale_factor: 0, autovacuum_vacuum_insert_threshold: 1_000_000, autovacuum_freeze_min_age: 0},
} as const;
export type Arm = keyof typeof arms;
export type Candidate = Exclude<Arm, 'D0'>;
export type Window = {rate: Rate; arm: Arm; repeat: 1 | 2};

export function schedule(extra = false): Window[] {
  const base: Arm[] = ['D0', 'D1a', 'D2'];
  const extension: Arm[] = ['D1b'];
  return rates.flatMap(rate => {
    const first = extra ? extension : (seed % 2 === 0) === (rate === 50) ? base : base.toReversed();
    return [...first, ...first.toReversed()].map((arm, i) => ({rate, arm, repeat: i < first.length ? 1 : 2}));
  });
}

export const settings = ['log_autovacuum_min_duration=0', 'track_io_timing=on'];
export const stageSHash = 'f292201f4668bcf2f74b250d73f23ed778c30cf30237fd2848e94854be83ee84';
export const limits = {
  accepted: 0.99, dropped: 0.001, p95: 1.05, p95Ms: 1, p99: 1.10, p99Ms: 2,
  wal: 1.10, amortizedWal: 1.05, io: 1.15, cpu: 1.10, duty: 0.50,
  tpsSpread: 0.05, walSpread: 0.02, missingSamples: 0.05, tail: 0.50, walTie: 0.02, closingWal: 0.80,
};

const preflightArms: Arm[] = ['D0', 'D1a', 'D2'];
export const preflightPlan = {
  duration: 300,
  windows: preflightArms.map((arm): Window => ({rate: 250, arm, repeat: 1})),
};

export async function runPreflight(execute: (window: Window, duration: number) => Promise<unknown>) {
  for (const window of preflightPlan.windows) await execute(window, preflightPlan.duration);
}
