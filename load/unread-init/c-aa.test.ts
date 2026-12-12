import assert from 'node:assert/strict';
import test from 'node:test';
import { aaPairs, aaPoints, aaReadiness, aaScore, collectAA, requireAAEvidence, requireAARehearsal, retainAAEvidence } from './c-aa.ts';
import { noControl } from './c-control.ts';
import { cMatrix, pointId } from './c-fixture.ts';
import { cLimits } from './c-limits.ts';
import { cReadCells } from './c-reads.ts';
import { sha256 } from './paired-arms.ts';

const matrix = cMatrix(false);
const indexOf = (point: typeof aaPoints[number]) => matrix.findIndex(p => pointId(p) === pointId(point));
const pairsFor = (point: typeof aaPoints[number], first = 1, second = 1.03) => {
  const arm = (ms: number) => cReadCells(point).map(cell => ({ cell, sampleMs: Array(21).fill(ms) as number[], flags: [] }));
  return Array.from({ length: aaPairs }, (_, repeat) => {
    const order: ['a', 'b'] | ['b', 'a'] = (indexOf(point) + repeat) % 2 ? ['b', 'a'] : ['a', 'b'];
    return { repeat, order, [order[0]]: arm(first), [order[1]]: arm(second) } as {
      repeat: number; order: typeof order; a: ReturnType<typeof arm>; b: ReturnType<typeof arm>;
    };
  });
};

test('A/A registers three full-fixture templates and independently runs ten ordered read arms per template', async () => {
  const builds: string[] = [];
  const clones: string[] = [];
  const windows: { name: string; ms: number; point?: string }[] = [];
  let template: string | undefined;
  await collectAA({
    ...noControl,
    async within(name, ms, { point }, work) { windows.push({ name, ms, point }); return work(); },
  }, {
    async build(point) {
      assert.equal(template, undefined);
      template = pointId(point);
      builds.push(template);
    },
    async read(point, repeat, side) {
      assert.equal(pointId(point), template);
      const id = `${template}/${repeat}/${side}`;
      clones.push(id);
      return id;
    },
    finish(point, index, pairs) {
      assert.equal(pairs.length, aaPairs);
      for (const [repeat, pair] of pairs.entries()) {
        assert.equal(pair.repeat, repeat);
        assert.equal(pair.order[0], (index + repeat) % 2 ? 'b' : 'a');
        assert.equal(pair.a, `${pointId(point)}/${repeat}/a`);
        assert.equal(pair.b, `${pointId(point)}/${repeat}/b`);
      }
    },
    drop() { template = undefined; },
  });
  assert.deepEqual(builds, ['public-10x100-original', 'reactivate-10000x1-original', 'public-10000x1000-at-cutoff']);
  assert.equal(new Set(clones).size, 30);
  assert.equal(windows.filter(w => w.name === 'A/A read arm' && w.ms === cLimits.aa.readArm).length, 30);
  assert.deepEqual(windows.filter(w => w.ms === cLimits.aa.point25Template), [{
    name: 'A/A template', ms: cLimits.aa.point25Template, point: builds[2],
  }]);
});

test('A/A readiness requires the strict absolute median order delta for both median and p95', () => {
  const point = aaPoints[0];
  const index = indexOf(point);
  const pass = aaScore(point, index, pairsFor(point));
  assert.equal(pass.pass, true);
  assert.equal(pass.cells[0].median.orderDeltas.length, 5);
  assert.equal(pass.cells[0].median.medianAbsoluteDeviation, 0);
  for (const [first, second] of [[0, 0.1], [0.1, 0], [10, 11], [11, 10]]) {
    assert.equal(aaScore(point, index, pairsFor(point, first, second)).pass, false);
  }
  const tail = pairsFor(point);
  for (const pair of tail) pair[pair.order[1]][0].sampleMs.fill(4, 19);
  assert.equal(aaScore(point, index, tail).cells[0].median.pass, true);
  assert.equal(aaScore(point, index, tail).cells[0].p95.pass, false);
});

test('A/A drops its template if a read fails', async () => {
  const events: string[] = [];
  await assert.rejects(collectAA(noControl, {
    async build() { events.push('build'); },
    async read() { events.push('read'); throw new Error('read failed'); },
    finish() { assert.fail('incomplete A/A finished'); },
    drop() { events.push('drop'); },
  }), /read failed/);
  assert.deepEqual(events, ['build', 'read', 'drop']);
});

test('A/A drops the template after failed readiness and starts no later point', async () => {
  const events: string[] = [];
  await collectAA(noControl, {
    async build(point) { events.push(pointId(point)); },
    async read() {},
    finish() { events.push('failed readiness'); return false; },
    drop() { events.push('drop'); },
  });
  assert.deepEqual(events, [pointId(aaPoints[0]), 'failed readiness', 'drop']);
});

function passingAA(captureHash: string) {
  const points = aaPoints.map(point => {
    const pairs = pairsFor(point);
    const captures = Object.fromEntries(pairs.flatMap(({ repeat, order }) => order.map(side =>
      [`aa-${pointId(point)}-r${repeat + 1}-${side}.json.gz`, captureHash])));
    return { pairs, score: aaScore(point, indexOf(point), pairs), captures };
  });
  return { complete: true, pass: true, points };
}

test('A/A admission refuses incomplete, reordered, failed, or altered control evidence', () => {
  const report = passingAA('b'.repeat(64));
  const { points } = report;
  const verify = (_name: string, hash: string) => hash === 'b'.repeat(64);
  assert.equal(aaReadiness(report, verify), undefined);
  assert.throws(() => aaReadiness(report, () => false), /missing or altered A\/A raw plans/);
  assert.throws(() => aaReadiness({ ...report, complete: false }, verify), /incomplete/);
  assert.throws(() => aaReadiness({ ...report, points: points.slice(1) }, verify), /incomplete/);
  const altered = structuredClone(report);
  altered.points[0].score.pass = false;
  assert.throws(() => aaReadiness(altered, verify), /evidence mismatch/);
  const c = aaPoints[0];
  const bad = pairsFor(c, 1, 2);
  assert.match(aaReadiness({ ...report, pass: false, points: [{ ...points[0], pairs: bad, score: aaScore(c, indexOf(c), bad) },
    ...points.slice(1)] }, verify)!,
    /readiness failed/);
  const reordered = pairsFor(c);
  assert.throws(() => aaScore(c, indexOf(c), [reordered[1], reordered[0], ...reordered.slice(2)]), /reordered/);
  reordered[0].a[0].sampleMs.pop();
  assert.throws(() => aaScore(c, indexOf(c), reordered), /bounded reads/);
});

test('formal A/A admission checks exact evidence pins and requires a clean Ubuntu rehearsal', () => {
  const manifest = { complete: true, revision: 'fixture-sha', limitsSha256: 'limits' };
  const pins = { host: { platform: 'linux' }, node: 'v26.13.1', sourceHashes: { 'c-aa.ts': 'runner' } };
  const metadata = { dirty: '', look: null };
  const results = { complete: true, rehearsal: true, rehearsalGate: 'pass' };
  const expected = { ...manifest, ...pins };
  requireAARehearsal(manifest, pins, metadata, results, expected);
  assert.throws(() => requireAARehearsal(manifest, { ...pins, host: { platform: 'darwin' } }, metadata, results, expected), /Ubuntu rehearsal/);
  assert.throws(() => requireAARehearsal({ ...manifest, revision: 'other' }, pins, metadata, results, expected), /matching revision/);
  assert.throws(() => requireAARehearsal(manifest, pins, { ...metadata, dirty: ' M runner.ts' }, results, expected), /clean Ubuntu/);
  for (const invalid of [null, {}, { ...results, complete: false }, { ...results, complete: 1 },
    { ...results, rehearsal: false }, { ...results, rehearsal: 'true' }, { ...results, rehearsalGate: undefined },
    { ...results, rehearsalGate: 'inconclusive' }, { ...results, rehearsalGate: 'fail' }]) {
    assert.throws(() => requireAARehearsal(manifest, pins, metadata, invalid, expected), /passing rehearsal gate/);
  }
});

test('extension A/A admission requires a SHA-256 pin for the current revision', () => {
  const valid = { revision: 'fixture-sha', hash: 'a1'.repeat(32) };
  assert.deepEqual(requireAAEvidence(valid, valid.revision), valid);
  for (const invalid of [undefined, null, true, 'proof', [], {}, { hash: valid.hash }, { ...valid, revision: 'other' },
    { ...valid, hash: 1 }, { ...valid, hash: 'a'.repeat(63) }, { ...valid, hash: 'a'.repeat(65) }, { ...valid, hash: 'g'.repeat(64) }]) {
    assert.throws(() => requireAAEvidence(invalid, valid.revision), /pinned A\/A proof with matching revision and a SHA-256 hash/);
  }
});

test('each formal look retains verified A/A bytes and refuses a missing or altered parent report or capture', () => {
  const revision = 'fixture-sha';
  const raw = Buffer.from('raw plan bytes');
  const report = passingAA(sha256(raw));
  const rehearsal = new Map(report.points.flatMap(point => Object.keys(point.captures).map(file => [file, raw])));
  rehearsal.set('aa.json', Buffer.from(JSON.stringify(report)));
  const retain = (files: Map<string, Buffer>, output: Map<string, Buffer>, parent?: { revision: string; hash: string }) =>
    retainAAEvidence(revision, file => {
      const bytes = files.get(file);
      if (!bytes) throw new Error(`missing ${file}`);
      return bytes;
    }, (file, bytes) => { output.set(file, bytes); }, parent);
  const first = new Map<string, Buffer>();
  const pin = retain(rehearsal, first);
  const second = new Map<string, Buffer>();
  assert.deepEqual(retain(first, second, pin), pin);
  assert.deepEqual(first, rehearsal);
  assert.deepEqual(second, rehearsal);

  const capture = Object.keys(report.points[0].captures)[0];
  for (const file of ['aa.json', capture]) {
    const absent = new Map(first);
    absent.delete(file);
    assert.throws(() => retain(absent, new Map(), pin), { message: `missing ${file}` });
    const altered = new Map(first);
    altered.set(file, Buffer.concat([first.get(file)!, Buffer.from('\n')]));
    assert.throws(() => retain(altered, new Map(), pin),
      file === 'aa.json' ? /pinned SHA-256 hash/ : /altered A\/A raw plans/);
  }
});
