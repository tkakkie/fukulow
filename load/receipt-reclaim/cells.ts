export const marginUs = 2_000_000;
export const reachSeconds = 263;
export const completionSeconds = 272;
export const sampleLimitMs = 100;
export const fixtureSeed = 'PREREG-883-v3';
export const bucketMs = 200;
export const expiryTailSeconds = 60;
// Seed planning (lead) and the INVALID thresholds approved in PREREG-883 rev 3.2.
export const minimumSeedLeadMs = 5_000;
export const seedRowsPerSecond = 50_000;
export const liveCommitLimitMs = 1_000;

export const expiringRowsPerOrganization = (cell: Cell) => Math.ceil((cell.seconds + expiryTailSeconds) * cell.rate);

export type Cell = {
  id: string;
  organizations: number;
  active: number;
  rate: number;
  initialRows: number;
  seconds: number;
  live: boolean;
};

export const cells: readonly Cell[] = [
  { id: 'R1', organizations: 2000, active: 4, rate: 125, initialRows: 20_000, seconds: 600, live: true },
  { id: 'R2', organizations: 2000, active: 200, rate: 2.5, initialRows: 0, seconds: 600, live: true },
  { id: 'N0', organizations: 50, active: 1, rate: 15_000, initialRows: 0, seconds: 180, live: false },
];
export const smoke: Cell = { id: 'smoke', organizations: 50, active: 2, rate: 2.5, initialRows: 200, seconds: 12, live: true };
