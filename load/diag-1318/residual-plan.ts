import { duration, order, planned, walPlan } from './wal-check-report.ts';

const MiB = 2 ** 20;
export const residualRehearsalSeconds = 30;
export const residualOrder = [...order, 16, 1, 1, 16] as const;
export const recording = {
  periodMs: 1000, baselineMs: 60_000, checkpointDrainMs: 180_000, maxTrafficDrainMs: 20_000,
  maxJitterMs: 250, maxSamplerCorePercent: 10, cpuBudgetTicks: 10,
  maxMissingPercent: 5, maxConsecutiveMissing: 3,
  maxClockSkewMs: 100, observerTimeoutMs: 850, hostCheckTicks: 5,
  outputFloorBytes: 1024 * MiB, rawK6Bytes: 512 * MiB, sampleBytes: 64 * MiB, compactTrafficBytes: 16 * MiB, logBytes: 64 * MiB,
} as const;
export const cellRecordingBytes = recording.rawK6Bytes + recording.sampleBytes + recording.compactTrafficBytes + recording.logBytes;
export const totalRecordingBytes = residualOrder.length * cellRecordingBytes;
export const comparison = {
  binMs: 10_000, matchAgeMs: 10_000, minSamplesPerBin: 9, minIssuedPerBin: 1000,
  minPairs: 2, minExposedTimeouts: 10, repeatCount: 2, rateRatio: 3, minSignalTicks: 2,
  slowMs: 1000, slowShare: 0.05, leadMs: 10_000, blockerOverlapShare: 0.5,
  deviceMs: 5, ioPsiPercent: 5, baselineMultiplier: 2, runnableGrowth: 2,
  matchDeviceMs: 2, matchPsiPoints: 2, matchQueue: 1,
} as const;

export const residualPlan = {...walPlan, mode: 'residual', maxWalSizeGB: residualOrder, duration, planned,
  recording, cellRecordingBytes, totalRecordingBytes, comparison, poolMetrics: 'unavailable (no endpoint in pinned app)'};
