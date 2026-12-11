import type { CControl } from './c-control.ts';
import { isDeepStrictEqual } from 'node:util';
import { sha256 } from './paired-arms.ts';
import { captureRoute, switchState, verifyFrontier } from './c-evidence.ts';
import { cFixture, cMatrix, pointId, type CPoint } from './c-fixture.ts';
import { cLimits, cPointCaps, cProbeTransactions } from './c-limits.ts';
import { cReadCells, collectReadTrial, type CReadSql } from './c-reads.ts';
import { requireReadSeries } from './c-read-validity.ts';
import type { Database } from './database.ts';
import { percentile } from './model.ts';
import { planGate } from './c-plans.ts';
import { fullReadRepetitions } from './paired-rules.ts';
import { captureRuntimeRole } from './runtime-role.ts';
import { accessMutation, begin, sender } from './sql.ts';
import { recordFailure, stopOnPlanFailure, type RecordFailure } from './c-fail-fast.ts';

export const aaPoints = cMatrix(false).filter(p => p.stratum === 'at-cutoff' ||
  p.stratum === 'original' && (p.operation === 'public' && p.topics === 10 && p.members === 100 ||
    p.operation === 'reactivate' && p.topics === 10000 && p.members === 1));
export const aaPairs = 5;
const aaOrder = (index: number, repeat: number): ['a', 'b'] | ['b', 'a'] =>
  (index + repeat) % 2 ? ['b', 'a'] : ['a', 'b'];
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
type Reads = Omit<Awaited<ReturnType<typeof captureReads>>['reads'][number], 'plans'>[];
type AAPair = { repeat: number; order: ReturnType<typeof aaOrder>; a: Reads; b: Reads };
type AARecord = { score: ReturnType<typeof aaScore>; pairs: AAPair[]; captures: Record<string, string> };
const captureFile = (point: CPoint, repeat: number, side: 'a' | 'b') => `aa-${pointId(point)}-r${repeat + 1}-${side}.json.gz`;

export function requireAARehearsal(manifest: { complete: boolean; revision: string; limitsSha256: string },
    pins: { host: { platform: string }; node: string; sourceHashes: Record<string, string> },
    metadata: { dirty: string; look: unknown }, results: { complete?: unknown; rehearsal?: unknown; rehearsalGate?: unknown } | null,
    expected: { revision: string; limitsSha256: string; node: string;
      sourceHashes: Record<string, string> }) {
  if (manifest?.complete !== true || manifest.revision !== expected.revision || manifest.limitsSha256 !== expected.limitsSha256 ||
      metadata?.dirty !== '' || metadata.look !== null || pins?.host?.platform !== 'linux' ||
      pins.node !== expected.node || !isDeepStrictEqual(pins.sourceHashes, expected.sourceHashes)) {
    throw new Error('A/A requires a complete clean Ubuntu rehearsal with matching revision, Node, limits and source pins');
  }
  if (results?.complete !== true || results.rehearsal !== true || results.rehearsalGate !== 'pass') {
    throw new Error('A/A requires complete rehearsal results with a passing rehearsal gate');
  }
}

export function requireAAEvidence(evidence: unknown, revision: string) {
  const pin = evidence as { revision?: unknown; hash?: unknown } | null | undefined;
  if (!pin || typeof pin !== 'object' || Array.isArray(pin) || pin.revision !== revision ||
      typeof pin.hash !== 'string' || !/^[a-f0-9]{64}$/i.test(pin.hash)) {
    throw new Error('parent formal run requires a pinned A/A proof with matching revision and a SHA-256 hash');
  }
  return { revision, hash: pin.hash };
}

export function retainAAEvidence(revision: string, read: (file: string) => Buffer,
    write: (file: string, bytes: Buffer) => void, parent?: ReturnType<typeof requireAAEvidence>) {
  const artifact = read('aa.json');
  const hash = sha256(artifact);
  if (parent && hash !== parent.hash) throw new Error('parent aa.json does not match its pinned SHA-256 hash');
  const reason = aaReadiness(JSON.parse(artifact.toString('utf8')), (file, expected) => {
    const bytes = read(file);
    if (sha256(bytes) !== expected) return false;
    write(file, bytes);
    return true;
  });
  if (reason) throw new Error(reason);
  write('aa.json', artifact);
  return { revision, hash };
}

export function aaReadiness(report: { complete: boolean; pass: boolean; points: AARecord[] },
    verifyCapture: (name: string, hash: string) => boolean) {
  if (report?.complete !== true || !Array.isArray(report.points) || report.points.length !== aaPoints.length) {
    throw new Error('A/A evidence is incomplete');
  }
  const matrix = cMatrix(false);
  for (const [i, point] of aaPoints.entries()) {
    const record = report.points[i];
    const score = aaScore(point, matrix.findIndex(p => pointId(p) === pointId(point)), record?.pairs ?? []);
    if (!isDeepStrictEqual(score, record.score)) throw new Error(`A/A evidence mismatch for ${pointId(point)}`);
    if (!score.pass) return `A/A readiness failed for ${pointId(point)}`;
    for (const pair of record.pairs) for (const side of pair.order) {
      const file = captureFile(point, pair.repeat, side);
      const hash = record.captures?.[file];
      if (!hash || !/^[a-f0-9]{64}$/.test(hash) || !verifyCapture(file, hash)) {
        throw new Error(`missing or altered A/A raw plans: ${file}`);
      }
    }
  }
  if (report.pass !== true) throw new Error('A/A report status does not match its samples');
}

export function aaScore(point: CPoint, index: number, pairs: AAPair[]) {
  const expected = cReadCells(point);
  if (pairs.length !== aaPairs || [...pairs].some((pair, repeat) => !pair || pair.repeat !== repeat ||
    pair.order?.join(',') !== aaOrder(index, repeat).join(','))) throw new Error('missing or reordered A/A pairs');
  for (const pair of pairs) for (const side of pair.order) {
    requireReadSeries(expected, pair[side], row => row.cell, row => row.sampleMs, fullReadRepetitions);
    if (pair[side].some(cell => [...cell.sampleMs].some(n => typeof n !== 'number') || !Array.isArray(cell.flags))) {
      throw new Error('invalid A/A samples or plan flags');
    }
  }
  const cells = expected.map((cell, i) => {
    const stats = (statistic: (xs: number[]) => number) => {
      const samples = pairs.map(pair => pair.order.map(side => statistic(pair[side][i].sampleMs)));
      const orderDeltas = samples.map(([first, second]) => second - first);
      // Ten Eager clone statistics, with the usual midpoint median.
      const eager = samples.flat().sort((a, b) => a - b);
      const limit = Math.max(0.05 * ((eager[4] + eager[5]) / 2), 0.1);
      const pairedOrderDelta = median(orderDeltas);
      return { samples, eagerMedian: (eager[4] + eager[5]) / 2, limit, pairedOrderDelta, orderDeltas,
        range: [Math.min(...orderDeltas), Math.max(...orderDeltas)],
        medianAbsoluteDeviation: median(orderDeltas.map(delta => Math.abs(delta - pairedOrderDelta))),
        pass: Math.abs(pairedOrderDelta) < limit };
    };
    const plan = planGate(pairs.flatMap(pair => [...pair.a[i].flags, ...pair.b[i].flags]));
    return { cell, median: stats(median), p95: stats(xs => percentile(xs, 0.95)), plan };
  });
  const pass = cells.every(c => c.median.pass && c.p95.pass && c.plan.verdict === 'pass');
  return { point: pointId(point), pass, cells };
}

async function captureReads(db: Database, name: string, point: CPoint, sql: CReadSql, control: CControl, fail: RecordFailure) {
  const writer = db.open(name);
  try {
    const role = await captureRuntimeRole(writer, 'aaReader');
    const state = switchState(db, name, false);
    const read = await collectReadTrial(db, name, writer, writer, point, sql, () => '', {
      captures: fullReadRepetitions, oracles: false,
      onPlan: plan => control.evidence({ plan }),
      onCapture: cell => stopOnPlanFailure(fail, cell.flags, cell),
      capture: ({ stage, cell, mode, plans, flags }) => ({ cell: `${stage}/${cell}/${mode}`, plans, flags,
        sampleMs: plans.map(([plan]) => plan['Execution Time']) }),
    });
    return { role, state, ...read };
  } finally {
    await writer.close();
  }
}

export async function collectAA<T>(control: CControl, io: {
  build(point: CPoint): Promise<void>;
  read(point: CPoint, repeat: number, side: 'a' | 'b'): Promise<T>;
  finish(point: CPoint, index: number, pairs: { repeat: number; order: ReturnType<typeof aaOrder>; a: T; b: T }[]): boolean | void;
  drop(): void;
}) {
  const matrix = cMatrix(false);
  for (const point of aaPoints) {
    const index = matrix.findIndex(p => pointId(p) === pointId(point));
    const id = pointId(point);
    const setup = point.stratum === 'at-cutoff' ? cLimits.aa.point25Template : cPointCaps(point).setup;
    try {
      await control.within('A/A template', setup, { phase: 'aa-template', point: id, arm: 'eager' }, () => io.build(point));
      const pairs = [];
      for (let repeat = 0; repeat < aaPairs; repeat++) {
        const order = aaOrder(index, repeat);
        const captures = new Map<'a' | 'b', T>();
        for (const side of order) {
          const value = await control.within('A/A read arm', cLimits.aa.readArm,
            { phase: `aa-read-${side}`, point: id, arm: 'eager', repeat }, () => io.read(point, repeat, side));
          captures.set(side, value);
        }
        pairs.push({ repeat, order, a: captures.get('a')!, b: captures.get('b')! });
      }
      control.stage('aa-aggregate', { point: id, arm: undefined, repeat: undefined });
      if (io.finish(point, index, pairs) === false) return;
    } finally {
      control.stage('aa-template-cleanup', { point: id, arm: 'eager', repeat: undefined });
      io.drop();
    }
  }
}

export async function runAA(db: Database, sql: CReadSql, control: CControl,
    check: () => void, save: (file: string, data: unknown) => string) {
  const template = 'c_aa_template';
  const clone = 'c_aa_read';
  const results: AARecord[] = [];
  let templateCreated = false;
  await collectAA(control, {
    async build(point) {
      check();
      db.clone(template, 'c_base');
      templateCreated = true;
      db.sql(cFixture(point), template);
      const writer = db.open(template);
      try {
        const state = switchState(db, template, false);
        const role = await captureRuntimeRole(writer, 'aaTemplateWriter');
        const tx = cProbeTransactions(point);
        await writer.query(`${tx.access}${accessMutation(point)}; ${tx.endAccess} COMMIT;`);
        const route = await captureRoute(writer, point, false);
        await verifyFrontier(writer, point);
        await writer.query(`${begin}${sender} COMMIT;`);
        save(`aa-${pointId(point)}-template.json`, { state, role, route });
      } finally {
        await writer.close();
      }
    },
    async read(point, repeat, side) {
      check();
      db.clone(clone, template);
      try {
        const file = captureFile(point, repeat, side);
        const fail = recordFailure(control, evidence => save(file.replace('.json.gz', '-failure.json.gz'), { point, repeat, side, evidence }));
        const result = await captureReads(db, clone, point, sql, control, fail);
        const hash = save(file, { point, repeat, side, template, ...result });
        return { hash, bindings: result.bindings, reads: result.reads.map(({ plans: _plans, ...cell }) => cell) };
      } catch (error) {
        control.abort(error);
        throw error;
      } finally {
        db.drop(clone);
      }
    },
    finish(point, index, pairs) {
      const registered = pairs.map(({ a, b, ...pair }) => {
        if (!isDeepStrictEqual(a.bindings, b.bindings) || !isDeepStrictEqual(a.bindings, pairs[0].a.bindings)) {
          throw new Error('A/A read bindings differ between clones or repeats');
        }
        return { ...pair, a: a.reads, b: b.reads };
      });
      const captures = Object.fromEntries(pairs.flatMap(pair => pair.order.map(side =>
        [captureFile(point, pair.repeat, side), pair[side].hash])));
      const score = aaScore(point, index, registered);
      results.push({ score, pairs: registered, captures });
      save('aa.json', { complete: results.length === aaPoints.length, points: results,
        pass: results.length === aaPoints.length && results.every(result => result.score.pass) });
      return score.pass;
    },
    drop() {
      if (templateCreated) db.drop(template);
      templateCreated = false;
    },
  });
  return results.map(record => record.score);
}
