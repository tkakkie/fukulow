import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../harness-core/sealed-jsonl.ts';
import { readEvidence, rehearsalLabel, requireFormalApproval } from './gate.ts';
import { correctnessBlocks, judge, type Round } from './judge.ts';
import { checkPatch } from './pins.ts';
import { invalidEditedAt } from './traffic.ts';

const pins = {harness: 'a'.repeat(40), app: 'sha256:' + 'b'.repeat(64), db: 'sha256:' + 'c'.repeat(64)};
const provenance = JSON.stringify({mode: 'rehearsal', label: rehearsalLabel, pins}) + '\n';
const raw = '{"round":1}\n';
const makeSeal = (changes: Record<string, unknown> = {}) => JSON.stringify({mode: 'rehearsal', label: rehearsalLabel,
  pins, complete: true, rawSha256: sha256(raw), provenanceSha256: sha256(provenance), ...changes});
const approval = (seal: string) => ({issue: 287, mode: 'formal', pins, date: '2026-12-09', quote: 'Approved #287 formal run',
  rehearsalSha256: sha256(seal)});

test('only the pinned bytes can be applied as the measurement patch', () => {
  const patch = readFileSync(new URL('./enable-writes.patch', import.meta.url));
  assert.doesNotThrow(() => checkPatch(patch));
  assert.throws(() => checkPatch(Buffer.concat([patch, Buffer.from('\n')])), /SHA-256 mismatch/);
});

test('formal refuses absent, incorrect and inappropriate approval', () => {
  const seal = makeSeal();
  for (const go of [undefined, {...approval(seal), quote: ' '}, {...approval(seal), mode: 'rehearsal'},
    {...approval(seal), issue: 286}, {...approval(seal), pins: {...pins, harness: 'd'.repeat(40)}}]) {
    assert.throws(() => requireFormalApproval(pins, go, {raw, seal, provenance}), /explicit approval/);
  }
  assert.throws(() => requireFormalApproval(pins, approval(seal), undefined), /approved rehearsal seal/);
  assert.throws(() => requireFormalApproval(pins, approval('other'), {raw, seal, provenance}), /approved rehearsal seal/);
});

test('formal rejects smoke, incomplete rehearsal, image or SHA drift, and tampered raw data', () => {
  for (const changes of [{mode: 'smoke'}, {complete: false}, {pins: {...pins, app: pins.db}},
    {pins: {...pins, db: pins.app}}, {pins: {...pins, harness: 'c'.repeat(40)}}]) {
    const seal = makeSeal(changes);
    assert.throws(() => requireFormalApproval(pins, approval(seal), {raw, seal, provenance}), /completed rehearsal/);
  }
  const seal = makeSeal();
  assert.throws(() => requireFormalApproval(pins, approval(seal), {raw: raw + '\n', seal, provenance}), /tampered/);
  assert.throws(() => requireFormalApproval(pins, approval(seal), {raw, seal, provenance: '{}'}), /tampered/);
  assert.throws(() => requireFormalApproval(pins, approval(seal), {raw, seal, provenance}), /every rehearsal gate to pass/);
});

test('G7 fails on InvalidEditedAt in sealed response samples even when the saved checks pass', () => {
  const passed = {loggedOnce: true, stateMatches: true, searchConsistent: true, dbStateMatches: true,
    responseEditedAtMismatch: false, editedAtMismatch: false};
  const checks = Object.fromEntries(correctnessBlocks.map(block => [block, passed]));
  const g7 = (change: Partial<Round>) => {
    const raw = JSON.stringify({round: 1, checks, ...change}) + '\n';
    const seal = {mode: 'rehearsal', label: rehearsalLabel, pins, rawSha256: sha256(raw), provenanceSha256: sha256(provenance)};
    return judge('rehearsal', readEvidence(seal, raw, provenance)).rounds[0].gates.G7;
  };
  assert.equal(g7({}), 'PASS');
  const response = {status: 200, error: invalidEditedAt};
  const requests = [{...response, operation: 'edit' as const, scheduledMs: 0, startedMs: 0, completedMs: 1}];
  const outcomes = [{...response, index: 0, elapsedMs: 1}];
  const replay = {counts: {send: 0, edit: 0, delete: 0}, latencyMs: [], errors: 1, positioned: 0,
    preparation: [{...response, operation: 'edit' as const}]};
  const changes: Record<string, Partial<Round>> = {
    typical: {typical: {edit: {requests}}},
    maximum: {maximum: {edit: {requests}}},
    baseline: {impact: {baseline: {requests}}},
    mixed: {impact: {mixed: {requests}}},
    peakMaximum: {peak: {maximum: {edit: {outcomes}}}},
    peakExpansion: {peak: {expansion: {edit: {outcomes}}}},
    steady: {steady: {requests}},
    replaySendOnly: {replay: {'send-only': replay}},
    replayMixed: {replay: {mixed: replay}},
  };
  for (const [arm, change] of Object.entries(changes)) assert.equal(g7(change), 'FAIL', arm);
  for (const key of ['dbStateMatches', 'responseEditedAtMismatch', 'editedAtMismatch'] as const) {
    assert.equal(g7({checks: {...checks, 'G6-mixed': {...passed, [key]: undefined}}}), 'NOT EVALUATED', key);
  }
});

test('the gate report is identical with absent, huge or corrupt swap data', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ed287-gate-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const passed = {loggedOnce: true, stateMatches: true, searchConsistent: true, dbStateMatches: true,
    responseEditedAtMismatch: false, editedAtMismatch: false};
  const checks = Object.fromEntries(correctnessBlocks.map(block => [block, passed]));
  const raw = JSON.stringify({round: 1, checks}) + '\n';
  writeFileSync(join(dir, 'raw.jsonl'), raw);
  writeFileSync(join(dir, 'provenance.jsonl'), provenance);
  const gate = fileURLToPath(new URL('./gate.ts', import.meta.url));
  const report = () => execFileSync(process.execPath, [gate, dir], {encoding: 'utf8'});
  const digests = {rawSha256: sha256(raw)};
  writeFileSync(join(dir, 'seal.json'), makeSeal(digests));
  const baseline = report();
  assert.equal(JSON.parse(baseline).rounds[0].gates.G7, 'PASS');
  const huge = JSON.stringify({label: 'RECORD ONLY', host: {pswpoutDeltaPages: {value: Number.MAX_SAFE_INTEGER}},
    app: {swapCurrentBytes: {value: Number.MAX_SAFE_INTEGER}}}) + '\n';
  writeFileSync(join(dir, 'seal.json'), makeSeal({...digests, swapSha256: sha256(huge)}));
  for (const swap of [huge, 'corrupt JSONL']) {
    writeFileSync(join(dir, 'swap.jsonl'), swap);
    assert.equal(report(), baseline);
  }
  rmSync(join(dir, 'swap.jsonl'));
  assert.equal(report(), baseline);
});
