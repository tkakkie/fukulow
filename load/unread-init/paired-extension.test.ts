import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { matrix, type Point } from './model.ts';
import { loadExtension, planExtension as plan, pointName, updatePoint, type ExtensionLink, type PairedResults } from './paired-extension.ts';
import { evaluatePoint, evaluateRun, type Trial, type TrialPair } from './paired-gates.ts';
import { hostFingerprint, verifyRunPins, type DatabasePins, type LocalPins } from './paired-pins.ts';
import { accessChannelCount, channels, fullMembers, fullReadRepetitions, fullTopics, lookSchedule } from './paired-rules.ts';
import { pairedSummary } from './paired-summary.ts';
import { readCells } from './reads.ts';
import { pointFrontier, trialEvidence } from './fixtures/trial-evidence.ts';

const readRepetitions = fullReadRepetitions;
const points = matrix(fullTopics, fullMembers);
const selected = 5;
const name = pointName(points[selected], selected);
const other = 0;
const initialLook = lookSchedule[0];
const frontierFor = (source: PairedResults, key: string) => source.pointResults
  .find(({ point }, index) => pointName(point, index) === key)?.frontierEvidence;

function planExtension(source: PairedResults, names: string[], loadPairs: Parameters<typeof plan>[2],
    loadFrontier: Parameters<typeof plan>[3] = key => frontierFor(source, key)) {
  return plan(source, names, loadPairs, loadFrontier);
}

function pair(point: Point, repeat: number): TrialPair {
  const trial = (variant: Trial['variant']): Trial => ({
    ...point, repeat, variant, latencyMs: variant === 'eager' ? 10 : 5, walBytes: 10,
    ...trialEvidence(),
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
  const allPairs = points.map(point => Array.from({ length: initialLook.cumulativePairs }, (_, repeat) => pair(point, repeat)));
  allPairs[selected][0].d.multiChannelSenders[0].addedWaitMs = 2;
  for (const { eager, d } of allPairs[other]) d.latencyMs = eager.latencyMs + 1;
  const source: PairedResults = { complete: true, pilot: false, points, readRepetitions, look: initialLook, lookSchedule, channels,
    pointResults: points.map((point, index) => evaluatePoint(point, allPairs[index], initialLook, readRepetitions, pointFrontier(point))) };
  return { source, load: (requested: string) => [...allPairs[points.map(pointName).indexOf(requested)]] };
}

const runner = fileURLToPath(new URL('./paired-run.ts', import.meta.url));

test('extension refuses failed points, totals above 100 and mismatched read repetitions', () => {
  const { source, load } = originalRun();
  assert.equal(source.pointResults[other].look?.index, 1);
  assert.equal(source.pointResults[other].latency.gate.verdict, 'fail');
  assert.throws(() => planExtension(source, [pointName(points[other], other)], load), /cannot extend failed point/);
  assert.throws(() => planExtension({ ...source, readRepetitions: 20 }, [name], load), /read repetitions mismatch/);
  const run = spawnSync(process.execPath, [runner, '--extend', 'parent', '--points', name, '--repeats', '96'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Unknown option '--repeats'/);
});

test('extension refuses a CLI repeat override that would skip the next look', () => {
  const run = spawnSync(process.execPath, [runner, '--extend', 'parent', '--points', name, '--repeats', '20'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Unknown option '--repeats'/);
});

test('initial extension refuses a passing point', () => {
  const { source, load } = originalRun();
  assert.equal(source.pointResults[1].verdict, 'pass');
  assert.throws(() => planExtension(source, [pointName(points[1], 1)], load), /extension requires an inconclusive point/);
});

test('extension refuses an incomplete run', () => {
  const { source, load } = originalRun();
  assert.throws(() => planExtension({ ...source, complete: false }, [name], load), /extension requires a complete run/);
});

test('extension refuses a missing or changed schedule, look or per-point alpha', () => {
  const { source, load } = originalRun();
  const { lookSchedule: _, ...missingSchedule } = source;
  const wrongSchedule = lookSchedule.map(look => ({ ...look, alpha: 0.05 }));
  for (const record of [missingSchedule as PairedResults, { ...source, lookSchedule: wrongSchedule }]) {
    assert.throws(() => planExtension(record, [name], load), /look schedule mismatch/);
  }
  const { look: _missing, ...missingLook } = source;
  assert.throws(() => planExtension(missingLook as PairedResults, [name], load), /source look mismatch/);
  const pointResults = [...source.pointResults];
  pointResults[selected] = { ...pointResults[selected], look: { ...initialLook, alpha: 0.05 } };
  assert.throws(() => planExtension({ ...source, pointResults }, [name], load), /point look mismatch/);
  assert.throws(() => planExtension({ ...source, look: lookSchedule[1] }, [name], load), /requires an extension link/);
});

test('extension refuses historical trials without multi-Channel sender samples', () => {
  const { source, load } = originalRun();
  const [first, ...rest] = load(name);
  const { multiChannelSenders: _, ...oldTrial } = first.d;
  const historical = [{ ...first, d: oldTrial }, ...rest] as TrialPair[];
  assert.throws(() => planExtension(source, [name], () => historical), /missing multi-Channel sender samples/);
});

test('extension refuses missing trial evidence on both selected and carried points', () => {
  const { source, load } = originalRun();
  for (const index of [selected, other]) {
    const changed = pointName(points[index], index);
    const pairs = structuredClone(load(changed));
    delete pairs[0].d.roles.senderBaseline;
    assert.throws(() => planExtension(source, [name], key => key === changed ? pairs : load(key)), /missing runtime role evidence/);
    pairs[0].d.roles.senderBaseline = { ...load(changed)[0].d.roles.senderBaseline, trackFunctions: 'pl' };
    assert.throws(() => planExtension(source, [name], key => key === changed ? pairs : load(key)), /invalid track_functions setting/);
  }
});

test('extension refuses missing, invalid or changed frontier evidence on selected and carried points', () => {
  const { source, load } = originalRun();
  for (const index of [selected, other]) {
    const changed = pointName(points[index], index);
    const withEvidence = (value: ReturnType<typeof frontierFor>) =>
      () => planExtension(source, [name], load, key => key === changed ? value : frontierFor(source, key));
    assert.throws(withEvidence(undefined), /missing frontier path evidence/);
    const evidence = structuredClone(source.pointResults[index].frontierEvidence);
    evidence.d.writer.after.bulk.calls = 0;
    assert.throws(withEvidence(evidence), /invalid frontier path evidence/);
    const changedCounters = structuredClone(source.pointResults[index].frontierEvidence);
    changedCounters.eager.writer.after.perRow.calls++;
    assert.throws(withEvidence(changedCounters), /historical frontier path evidence mismatch/);
  }
});

test('extension refuses historical pairs that disagree with the recorded pair count or verdict', () => {
  const { source, load } = originalRun();
  const pairs = load(name);
  assert.throws(() => planExtension(source, [name], () => pairs.slice(0, -1)), /historical pair count mismatch/);
  pairs[0].d.multiChannelSenders[0].addedWaitMs = 1;
  assert.throws(() => planExtension(source, [name], () => pairs), /historical point verdict mismatch/);
});

function advance(source: PairedResults, names: string[], load: (name: string) => TrialPair[], addedWait = () => 1) {
  const { jobs, look, repeats } = planExtension(source, names, load);
  const extension: ExtensionLink = { from: '/parent', points: names, repeats, look };
  const pointResults = [...source.pointResults];
  for (const job of jobs) {
    for (const { repeat } of job.pending) {
      const next = pair(job.point, repeat);
      next.d.multiChannelSenders[0].addedWaitMs = addedWait();
      job.pairs.push(next);
    }
    updatePoint(pointResults, job, source.readRepetitions);
  }
  return { source: { ...source, look, extension, pointResults }, jobs,
    load: (requested: string) => [...(jobs.find(job => job.name === requested)?.pairs ?? load(requested))] };
}

test('extension continues repeat indices and arm order, evaluates all pairs, and carries untouched results', () => {
  const { source, load } = originalRun();
  const second = advance(source, [name], load);
  const [job] = second.jobs;
  assert.equal(job.index, selected);
  assert.deepEqual(job.pending, [
    { repeat: 5, order: ['eager', 'd'] }, { repeat: 6, order: ['d', 'eager'] }, { repeat: 7, order: ['eager', 'd'] },
    { repeat: 8, order: ['d', 'eager'] }, { repeat: 9, order: ['eager', 'd'] },
  ]);
  const results = second.source.pointResults;
  assert.deepEqual(results[selected].frontierEvidence, source.pointResults[selected].frontierEvidence);
  assert.deepEqual(results[selected].eagerTrackingDiagnostic, { evidencePlMs: 125, timedNoneMedianMs: 10 });
  assert.equal(results[selected].verdict, 'inconclusive');
  assert.deepEqual(results[selected].multiChannel.affected.max.deltas, [1, ...Array(9).fill(0)]);
  for (const [index, result] of results.entries()) if (index !== selected) assert.equal(result, source.pointResults[index]);
  assert.equal(evaluateRun(results), 'fail');
  const summary = pairedSummary(results, false, 'fail', 1, second.source.extension);
  assert.match(summary, /Added 5 pairs .* look 2 \(10 cumulative pairs, one-sided alpha 0.00625\)/);
  assert.ok(summary.includes(`| ${name} | 2 | 10 | 0.00625 |`));
  assert.ok(summary.includes(`| ${pointName(points[other], other)} | 1 | 5 | 0.03125 |`));
  const third = advance(second.source, [name], second.load);
  assert.equal(third.source.pointResults[selected].verdict, 'pass');
});

test('re-extension accepts only still-inconclusive points selected by the parent extension', () => {
  const { source, load } = originalRun();
  const unselected = pointName(points[1], 1);
  const unresolved = load(unselected);
  unresolved[0].d.multiChannelSenders[0].addedWaitMs = 2;
  source.pointResults[1] = evaluatePoint(points[1], unresolved, initialLook, readRepetitions, pointFrontier(points[1]));
  const second = advance(source, [name], load);
  assert.equal(planExtension(second.source, [name], second.load).jobs.length, 1);
  assert.throws(() => planExtension(second.source, [unselected], second.load), /extended by the parent run/);
  const third = advance(second.source, [name], second.load);
  assert.throws(() => planExtension(third.source, [name], third.load), /extension requires an inconclusive point/);
});

test('re-extension rejects a link with an increment that skipped a look or a different alpha', () => {
  const { source, load } = originalRun();
  const second = advance(source, [name], load);
  const third = advance(second.source, [name], second.load);
  const extension = third.source.extension;
  for (const link of [
    { ...extension, repeats: 20 },
    { ...extension, look: { ...extension.look, alpha: 0.05 } },
    { from: extension.from, points: extension.points, repeats: extension.repeats } as ExtensionLink,
  ]) {
    assert.throws(() => planExtension({ ...third.source, extension: link }, [name], third.load), /scheduled look increment/);
  }
});

test('the extension link records the next look and must match across saved artifacts', t => {
  const { source, load } = originalRun();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'paired-extension-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value));
  save('results.json', source);
  for (const key of points.map(pointName)) {
    save(`${key}-pairs.json`, load(key));
    save(`${key}-frontier.json`, frontierFor(source, key));
  }
  assert.deepEqual(loadExtension(dir, name).link, { from: dir, points: [name], repeats: 5, look: lookSchedule[1] });

  const second = advance(source, [name], load);
  save('results.json', second.source);
  save(`${name}-pairs.json`, second.load(name));
  save('metadata.json', { extension: { ...second.source.extension, look: { ...lookSchedule[1], alpha: 0.05 } } });
  const run = spawnSync(process.execPath, [runner, '--extend', dir, '--points', name], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /extension link mismatch between metadata.json and results.json/);
});

test('re-extension allows exactly 100 cumulative pairs and refuses 101', () => {
  const { source, load } = originalRun();
  let i = 0;
  const nextWait = () => i++ % 2 === 0 ? 2 : 1;
  const second = advance(source, [name], load, nextWait);
  const third = advance(second.source, [name], second.load, nextWait);
  const last = advance(third.source, [name], third.load, nextWait);
  const [job] = last.jobs;
  assert.equal(job.pairs.length, 100);
  assert.equal(last.source.pointResults[selected].verdict, 'inconclusive');
  assert.throws(() => planExtension(last.source, [name], last.load), /final scheduled look/);
  job.pairs.push(pair(job.point, 100));
  assert.throws(() => updatePoint(last.source.pointResults, job, readRepetitions), /scheduled pairs/);
});

test('extension requires identical revision, source, host, read repetition and database pins', () => {
  const local: LocalPins = { harnessCommit: 'harness-sha',
    armPins: { eager: { revision: 'a', commit: 'aa', files: {} }, d: { revision: 'b', commit: 'bb', files: { 'migration.sql': 'hash' } } },
    sourceHashes: { 'load/compose.yml': 'abc' }, senderBaselineMethod: 'warm', node: 'node', pinnedNode: 'node', sqlx: 'sqlx',
    readSqlHash: 'xyz', readRepetitions, hostFingerprint: hostFingerprint(), image: 'postgres@image' };
  const database: DatabasePins = { imageID: 'image-id', docker: { version: 'version', cpus: 1, memory: 1 }, postgres: 'PostgreSQL',
    settings: { synchronous_commit: 'on' }, sqlxMigrations: { eager: [1], d: [1, 2] } };
  const original = { ...local, ...database };
  verifyRunPins(original, local);
  verifyRunPins(original, database);
  verifyRunPins(original, { ...local, armPins: { ...local.armPins, eager: { ...local.armPins.eager, revision: 'aa' } } });
  assert.throws(() => verifyRunPins(original, { ...local, harnessCommit: 'different-sha' }), /extension pin mismatch: harnessCommit/);
  assert.throws(() => verifyRunPins(original, { ...local,
    armPins: { ...local.armPins, d: { ...local.armPins.d, files: { 'migration.sql': 'different-hash' } } },
  }), /extension pin mismatch: d revision or files/);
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
  for (const key of ['hostFingerprint', 'harnessCommit'] as const) {
    const oldMetadata: Partial<typeof original> = { ...original };
    delete oldMetadata[key];
    assert.throws(() => verifyRunPins(oldMetadata as typeof original, local), new RegExp(`extension pin mismatch: ${key}`));
  }
});
