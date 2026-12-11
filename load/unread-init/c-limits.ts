import { pointId, type CPoint } from './c-fixture.ts';
import { lookSchedule } from './paired-rules.ts';
import { sha256 } from './paired-arms.ts';
import { begin, defaultLockTimeoutSeconds, defaultStatementTimeoutSeconds, scopedBegin } from './sql.ts';

const seconds = (n: number) => n * 1000;
const minutes = (n: number) => seconds(n * 60);
const hours = (n: number) => minutes(n * 60);
const pointCaps = (setup: number, arm: number, pair: number) =>
  Object.freeze({ setup: minutes(setup), arm: minutes(arm), pair: minutes(pair) });
const sqlCaps = (lock: number, statement: number) => Object.freeze({ lock: seconds(lock), statement: seconds(statement) });

export const cLimits = Object.freeze({
  points: Object.freeze({
    original: pointCaps(15, 25, 50),
    '21': pointCaps(45, 135, 270),
    '25': pointCaps(75, 210, 420),
    '26–27': pointCaps(75, 140, 280),
    '28': pointCaps(45, 95, 190),
  }),
  sql: Object.freeze({
    ordinary: sqlCaps(defaultLockTimeoutSeconds, defaultStatementTimeoutSeconds),
    denseAccess: sqlCaps(defaultLockTimeoutSeconds, 3000),
    denseOverlap: sqlCaps(3150, 3300),
    gcAndMark: seconds(5),
  }),
  rendezvous: seconds(10),
  aa: Object.freeze({ readArm: minutes(15), point25Template: minutes(53) }),
  session: Object.freeze({ rehearsal: hours(48), look1: hours(96), extensionOverhead: hours(1), cleanup: minutes(10) }),
});
export const cLimitPins = Object.freeze({ limitsMs: cLimits, limitsSha256: sha256(JSON.stringify(cLimits)) });

function large(point: CPoint) {
  return point.topics === 10000 && point.members === 1000;
}

export function cPointCaps(point: CPoint) {
  if (!large(point)) return cLimits.points.original;
  switch (point.stratum) {
    case 'original': return point.operation === 'public' ? cLimits.points[21] : cLimits.points.original;
    case 'at-cutoff': return cLimits.points[25];
    case 'over-cutoff': case 'mixed': return cLimits.points['26–27'];
    case 'near-all-marked': return cLimits.points[28];
  }
}

export function cProbeTransactions(point: CPoint) {
  const dense = large(point) && ['at-cutoff', 'over-cutoff', 'mixed'].includes(point.stratum);
  const { ordinary, denseAccess, denseOverlap } = cLimits.sql;
  const transaction = ({ lock, statement }: typeof ordinary) =>
    `${scopedBegin}SET LOCAL statement_timeout='${statement}ms'; SET LOCAL lock_timeout='${lock}ms';`;
  // The writer's barrier acquisition keeps the ordinary settings. Change
  // statement_timeout only after acquisition so it applies to access itself.
  return {
    access: dense ? transaction(denseAccess) : begin,
    accessStatementSetting: dense ? `SET LOCAL statement_timeout='${denseAccess.statement}ms';` : '',
    endAccess: dense ? `SET LOCAL statement_timeout='${ordinary.statement}ms';` : '',
    sender: dense ? transaction(denseOverlap) : begin,
  };
}

export function cSessionCap(rehearsal: boolean, points: CPoint[], selected?: string[], lookIndex = 1) {
  if (rehearsal) return cLimits.session.rehearsal;
  if (lookIndex === 1) return cLimits.session.look1;
  const n = lookSchedule[lookIndex - 1].cumulativePairs - lookSchedule[lookIndex - 2].cumulativePairs;
  return cLimits.session.extensionOverhead + n * points.filter(point => selected?.includes(pointId(point)))
    .reduce((sum, point) => sum + cPointCaps(point).pair, 0);
}
