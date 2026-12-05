import { config } from './config.ts';

type Backlog = { readonly rows: number; readonly oldestExpiredAgeMs: number };
type Sample = { readonly organizations: Readonly<Record<string, Backlog>>; readonly total: Backlog };
type Visit = { readonly organization: string; readonly outcome: 'success' | 'failed' | 'timed-out' };
export type Sweep = { readonly visits: readonly Visit[]; readonly sample?: Sample };

const validBacklog = ({ rows, oldestExpiredAgeMs }: Backlog) => Number.isSafeInteger(rows) && rows >= 0 &&
  Number.isFinite(oldestExpiredAgeMs) && oldestExpiredAgeMs >= 0 && (rows !== 0 || oldestExpiredAgeMs === 0);
const grew = (current: Backlog, previous: Backlog) =>
  current.rows > previous.rows || current.oldestExpiredAgeMs > previous.oldestExpiredAgeMs;

export function judgeReclaim(sweeps: readonly Sweep[]) {
  const ids = config.reclaim.organizations.map(org => org.id);
  const complete: { sweep: number; sample: Sample }[] = [];
  for (const [index, { visits, sample }] of sweeps.entries()) {
    const seen = new Set(visits.map(visit => visit.organization));
    if (visits.some(visit => visit.outcome !== 'success') || !ids.every(id => seen.has(id))) continue;
    if (seen.size !== ids.length || !sample || !sample.total || !validBacklog(sample.total) ||
        Object.keys(sample.organizations).length !== ids.length) {
      return { status: 'INVALID' as const, reason: `missing or invalid sample for sweep ${index + 1}` };
    }
    const backlogs = ids.map(id => sample.organizations[id]);
    if (backlogs.some(backlog => !backlog || !validBacklog(backlog)) ||
        sample.total.rows !== backlogs.reduce((sum, backlog) => sum + backlog.rows, 0) ||
        sample.total.oldestExpiredAgeMs !== Math.max(...backlogs.map(backlog => backlog.oldestExpiredAgeMs))) {
      return { status: 'INVALID' as const, reason: `missing or inconsistent backlog for sweep ${index + 1}` };
    }
    complete.push({ sweep: index + 1, sample });
  }

  if (complete.length < config.reclaim.sweep.minimumComplete) {
    return { status: 'INVALID' as const, reason: 'fewer than three complete sweeps' };
  }
  const failures = complete.slice(1).flatMap(({ sweep, sample }, index) => {
    const previous = complete[index].sample;
    const organizations = ids.filter(id => grew(sample.organizations[id], previous.organizations[id]));
    const total = grew(sample.total, previous.total);
    return organizations.length || total ? [{ sweep, organizations, total }] : [];
  });
  return { status: failures.length ? 'FAIL' as const : 'PASS' as const, completeSweeps: complete.length, failures };
}
