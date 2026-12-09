import { pgbenchTimings } from '../sql-probes/515-replay/measure.ts';
import type { RecordEvidence } from './replay-calibration.ts';
import type { refillProbe } from './refill-probe.ts';
import { judgeRequests } from './requests.ts';

type Refill = ReturnType<typeof refillProbe>;
type PgbenchRun = Awaited<ReturnType<Refill['benchmark']>>;

export async function collectRefillEvidence(refill: Pick<Refill, 'probe'>, run: () => Promise<PgbenchRun>,
  count: number, save: RecordEvidence) {
  const probe = refill.probe();
  const requests = judgeRequests([probe.outcome]);
  save('refill-validation-probe', { ...probe, requests });
  if (requests.status === 'INVALID') return { requests, samples: [] };

  const result = await run();
  save('pgbench', result);
  if (result.placement && !result.placement.matches) {
    return { placementMismatch: true,
      requests: { status: 'INVALID' as const, reason: 'Ubuntu pgbench affinity differs from the #796 client set' }, samples: [] };
  }
  if (result.exitCode !== 0) {
    return { requests: { status: 'INVALID' as const, reason: `pgbench exited unsuccessfully (${result.exitCode})` }, samples: [] };
  }
  try {
    const samples = pgbenchTimings(result.log, count + 1).slice(1).map(ms => ({ ms }));
    return { requests, samples };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { requests: { status: 'INVALID' as const, reason: error.message }, samples: [] };
  }
}
