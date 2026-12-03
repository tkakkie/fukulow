import assert from 'node:assert/strict';
import test from 'node:test';
import { matrix, type Point } from './model.ts';
import { planExtension, pointName, updatePoint, type PairedResults } from './paired-extension.ts';
import { evaluatePoint, evaluateRun, type Trial, type TrialPair } from './paired-gates.ts';
import { hostFingerprint, verifyRunPins, type DatabasePins, type LocalPins } from './paired-pins.ts';
import { accessChannelCount, channels, fullMembers, fullReadRepetitions, fullTopics } from './paired-rules.ts';
import { readCells } from './reads.ts';

const readRepetitions = fullReadRepetitions;
const points = matrix(fullTopics, fullMembers);
const selected = 5;
const name = pointName(points[selected], selected);
const other = 0;

function pair(point: Point, repeat: number): TrialPair {
  const trial = (variant: Trial['variant']): Trial => ({
    ...point, repeat, variant, latencyMs: variant === 'eager' ? 10 : 5, walBytes: 10,
    rows: 1, insertedRows: 1, buffers: 0, senderMs: variant === 'eager' ? 11 : 6, senderBaselineMs: 1,
    writerWal: { bytes: 10, records: 10, fpi: 0 }, holdMs: { lower: 1, upper: 1 }, flags: {},
    readSession: { cacheCondition: 'warm', preparedStatements: [] },
    multiChannelSenders: Array.from({ length: channels }, (_, i) => ({
      id: String(i), fixtureIndex: i + 1, acquisitionIndex: i < accessChannelCount(point) ? i + 1 : null,
      latencyMs: 2, baselineMs: 1, addedWaitMs: 1, observedWait: i === 0,
    })),
    reads: readCells.flatMap(cell => {
      const [stage, query, mode] = cell.split('/');
      return Array.from({ length: readRepetitions }, () => ({ stage, query, mode, buffers: 0, ms: 1 }));
    }),
  });
  return { repeat, eager: trial('eager'), d: trial('d'), oracleDifferences: [] };
}

function originalRun() {
  const allPairs = points.map(point => Array.from({ length: 5 }, (_, repeat) => pair(point, repeat)));
  allPairs[selected][0].d.multiChannelSenders[0].addedWaitMs = 2;
  allPairs[other][0].oracleDifferences.push('baselines');
  const source: PairedResults = { complete: true, pilot: false, points, readRepetitions, repeats: 5, channels,
    pointResults: points.map((point, index) => evaluatePoint(point, allPairs[index], false, readRepetitions)) };
  return { source, load: (requested: string) => [...allPairs[points.map(pointName).indexOf(requested)]] };
}

test('extension refuses failed points, totals above 100 and mismatched read repetitions', () => {
  const { source, load } = originalRun();
  assert.throws(() => planExtension(source, [pointName(points[other], other)], 1, load), /cannot extend failed point/);
  assert.throws(() => planExtension(source, [name], 96, load), /total exceeds 100 pairs/);
  assert.throws(() => planExtension({ ...source, readRepetitions: 20 }, [name], 1, load), /read repetitions mismatch/);
});

test('extension continues repeat indices and arm order, evaluates all pairs, and carries untouched results', () => {
  const { source, load } = originalRun();
  const [job] = planExtension(source, [name], 3, load);
  assert.equal(job.index, selected);
  assert.deepEqual(job.pending, [
    { repeat: 5, order: ['eager', 'd'] }, { repeat: 6, order: ['d', 'eager'] }, { repeat: 7, order: ['eager', 'd'] },
  ]);
  for (const { repeat } of job.pending) job.pairs.push(pair(job.point, repeat));
  const results = [...source.pointResults];
  assert.equal(results[selected].verdict, 'inconclusive');
  updatePoint(results, job, source.pilot, source.readRepetitions);
  assert.equal(results[selected].verdict, 'pass');
  assert.deepEqual(results[selected].multiChannel.affected.max.deltas, [1, 0, 0, 0, 0, 0, 0, 0]);
  for (const [index, result] of results.entries()) if (index !== selected) assert.equal(result, source.pointResults[index]);
  assert.equal(evaluateRun(results), 'fail');
});

test('re-extension accepts only still-inconclusive points selected by the parent extension', () => {
  const { source, load } = originalRun();
  const passing = pointName(points[1], 1);
  const extension = { from: '/parent', points: [name, passing], repeats: 1 };
  assert.equal(planExtension({ ...source, extension }, [name], 1, load).length, 1);
  assert.throws(() => planExtension({ ...source, extension }, [passing], 1, load), /still-inconclusive point/);
  assert.throws(() => planExtension({ ...source, extension: { ...extension, points: [passing] } }, [name], 1, load),
    /extended by the parent run/);
});

test('extension requires identical revision, source, host, read repetition and database pins', () => {
  const local: LocalPins = { armPins: { eager: { revision: 'a', commit: 'aa', files: {} }, d: { revision: 'b', commit: 'bb', files: {} } },
    sourceHashes: { 'load/compose.yml': 'abc' }, senderBaselineMethod: 'warm', node: 'node', pinnedNode: 'node', sqlx: 'sqlx',
    readSqlHash: 'xyz', readRepetitions, hostFingerprint: hostFingerprint(), image: 'postgres@image' };
  const database: DatabasePins = { imageID: 'image-id', docker: { version: 'version', cpus: 1, memory: 1 }, postgres: 'PostgreSQL',
    settings: { synchronous_commit: 'on' }, sqlxMigrations: { eager: [1], d: [1, 2] } };
  const original = { ...local, ...database };
  verifyRunPins(original, local);
  verifyRunPins(original, database);
  verifyRunPins(original, { ...local, armPins: { ...local.armPins, eager: { ...local.armPins.eager, revision: 'aa' } } });
  const localMismatches = {
    armPins: { ...local.armPins, d: { ...local.armPins.d, commit: 'cc' } },
    sourceHashes: { 'load/compose.yml': 'changed' }, hostFingerprint: { ...local.hostFingerprint, hostname: 'different' },
    readRepetitions: 20, readSqlHash: 'changed', image: 'other-image',
  };
  for (const [key, value] of Object.entries(localMismatches)) {
    assert.throws(() => verifyRunPins(original, { ...local, [key]: value }), /extension pin mismatch/);
  }
  for (const [key, value] of Object.entries({ imageID: 'other', settings: {}, sqlxMigrations: {} })) {
    assert.throws(() => verifyRunPins(original, { ...database, [key]: value }), new RegExp(`extension pin mismatch: ${key}`));
  }
});
