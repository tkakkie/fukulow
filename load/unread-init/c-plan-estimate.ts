import { historicalPairs, type CPoint } from './c-fixture.ts';
import { plansPerCell } from './c-plan-trial.ts';
import { cReadCells, readStages } from './c-reads.ts';
import { accessChannelCount } from './paired-rules.ts';

export function planEstimate(points: CPoint[]) {
  const armTrials = points.length * 2;
  const cellModes = points.reduce((n, p) => n + cReadCells(p).length, 0) * 2;
  const capturedPlans = cellModes * plansPerCell;
  // Each cell and mode also runs one unmeasured warmup EXPLAIN ANALYZE.
  const executedPlans = cellModes * (plansPerCell + 1);
  const eagerWrites = points.reduce((n, p) => n + (p.topics + 1) * p.members * accessChannelCount(p)
    * (p.operation === 'regrant' ? 2 : 1), 0) * 2;
  const oracleRows = points.reduce((n, p) => n + p.topics * accessChannelCount(p)
    * (1 + p.members + Number(p.stratum === 'mixed')) * readStages(p).length, 0) * 2;
  const historyRows = points.reduce((n, p) => n + historicalPairs(p), 0) * 2;
  // Charge both arms the historical #403 Eager write rate. Budget separately for
  // cloning, history, read plans and the sorted, streamed oracle on Ubuntu.
  const seconds = armTrials * 5 + (eagerWrites + historyRows * 10) / 40_000 + oracleRows / 60_000 + executedPlans * 0.5;
  const minutes = Math.ceil(seconds * 2 / 60);
  const outputFreeGiB = Math.ceil(oracleRows * 60 / 2 ** 30) + 2;
  // One clone at a time, with room for indexes, WAL and oracle sort spill.
  const dockerFreeGiB = 20;
  return { host: 'Ubuntu', armTrials, plansPerCell, capturedPlans, executedPlans, oracleRows, minutes, outputFreeGiB, dockerFreeGiB,
    estimateBasis: 'Planning allowance from #403 Eager write rates and assumed Ubuntu read/oracle throughput.' };
}
