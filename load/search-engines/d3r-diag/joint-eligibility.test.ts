import assert from 'node:assert/strict';
import test from 'node:test';
import type { Census } from './census.ts';
import type { Fixture } from './fixture.ts';
import { jointEligibility } from './joint-eligibility.ts';
import type { JointExactness } from './joint-exactness.ts';
import { jointCells, jointId } from './joint-plan.ts';
import type { observeJoint } from './joint-observations.ts';

const variants = ['V1', 'V0', 'V2', 'V2+absence', 'Full'] as const;
const fixture = {a4: Array.from({length: 66}, (_, i) => ({id: String(i), scope: 224, raw: 'api'}))} as Fixture;
const census = {queries: [{id: 'T1', scope: 224}]} as Census;
function check(change?: (cells: ReturnType<typeof observeJoint>['cells'], controls: JointExactness[]) => void, winner = 'api') {
  const cells: ReturnType<typeof observeJoint>['cells'] = jointCells.map(cell => ({
    id: jointId(cell), arm: cell.variant, a3: 'PASS', fingerprint: 'PASS', planCheck: 'PASS', shapeErrors: [], observed: [],
    counters: {driving: 4704, probes: 2490, visits: 21, selection: 32768, absenceSeeks: 0}, complete: 12,
  }));
  const controls: JointExactness[] = variants.flatMap(variant => [
    ...fixture.a4.map(({id, scope}) => ({id, scope, variant, suite: 'A4' as const, rows: [1], ok: true})),
    ...(variant === 'V0' ? [] : [{id: 'T1', scope: 224 as const, variant, suite: 'census' as const, rows: [1], ok: true}]),
  ]);
  change?.(cells, controls);
  return jointEligibility(fixture, census, {cells, errors: [], timings: {}}, controls, {V2: winner, 'V2+absence': 'api', Full: 'api'});
}

test('A1 and A2 require 12 completions and the exact T1 counters', () => {
  assert.equal(check().gates[0].status, 'PASS');
  assert.equal(check(cells => { cells.find(c => c.id === 'T4a-224-V2')!.complete = 11; }).gates[0].a1, 'FAIL');
  assert.equal(check(cells => { cells.find(c => c.id === 'T1-224-V2')!.complete = 11; }).gates[0].a2, 'FAIL');
  assert.equal(check(undefined, '開発').gates[0].a2, 'FAIL');
  for (const key of ['driving', 'probes', 'visits'] as const) {
    assert.equal(check(cells => { cells.find(c => c.id === 'T1-224-V2')!.counters![key]++; }).gates[0].a2, 'FAIL');
  }
  assert.equal(check(cells => { cells.find(c => c.id === 'T1-224-V2')!.counters = undefined; }).gates[0].a2, 'NOT DECIDABLE');
});

test('censored V1 and Vf plans do not limit candidate A3 even on the quartet', () => {
  for (const id of ['N-L120-224-V1', 'T1-224-V1', 'T2a-224-Vf']) {
    const result = check(cells => {
      const reference = cells.find(c => c.id === id)!;
      reference.a3 = 'NOT DECIDABLE';
      reference.planCheck = 'NOT DECIDABLE';
    });
    assert.deepEqual(result.gates.map(g => [g.a3, g.status]), Array(3).fill(['PASS', 'PASS']), id);
  }
});

test('V0 anchors and every candidate cell require repeatable counters', () => {
  for (const id of ['T1-224-V0', 'T4a-224-V0', 'L1-224-V0', 'N-L29-1-V2+absence']) {
    const result = check(cells => {
      const cell = cells.find(c => c.id === id)!;
      cell.a3 = 'NOT DECIDABLE';
    });
    assert.deepEqual(result.gates.map(g => g.a3), id.endsWith('V0')
      ? Array(3).fill('NOT DECIDABLE') : ['PASS', 'NOT DECIDABLE', 'PASS'], id);
  }
  assert.deepEqual(check(cells => { cells.pop(); }).errors, ['Missing, unexpected or duplicate observed cell']);
});

test('contradictory or invalid completed reference plans still block candidates', () => {
  for (const field of ['a3', 'planCheck'] as const) {
    const result = check(cells => {
      const reference = cells.find(c => c.id === 'N-L120-224-V1')!;
      reference[field] = 'FAIL';
    });
    assert.ok(result.gates.every(g => g.status === 'FAIL'), field);
  }
});

test('A3 rejects non-anchor counter drift and A4 requires 66 OK against both oracles', () => {
  assert.equal(check(cells => { cells.find(c => c.id === 'N-L29-1-V2')!.a3 = 'FAIL'; }).gates[0].a3, 'FAIL');
  assert.equal(check(cells => { cells.find(c => c.id === 'T4a-224-V0')!.a3 = 'FAIL'; }).gates[0].a3, 'FAIL');
  assert.equal(check(cells => { cells.find(c => c.id === 'L1-224-V0')!.a3 = 'FAIL'; }).gates[0].status, 'FAIL');
  for (const variant of ['V0', 'V2']) {
    assert.equal(check((_, controls) => { controls.find(r => r.variant === variant)!.ok = false; }).gates[0].a4, 'FAIL');
  }
  assert.equal(check((_, controls) => {
    controls.find(r => r.variant === 'V2' && r.suite === 'census')!.ok = false;
  }).gates[0].a4, 'FAIL');
  assert.deepEqual(check((_, controls) => { controls.find(r => r.variant === 'V1')!.ok = false; }).errors,
    ['V1 exactness failure']);
  assert.deepEqual(check((_, controls) => { controls.pop(); }).errors, ['Missing, unexpected or duplicate exactness record']);
});

test('a censored historical fingerprint cannot establish eligibility', () => {
  const result = check(cells => {
    cells.find(c => c.id === 'T1-224-V1')!.fingerprint = 'NOT DECIDABLE';
  });
  assert.deepEqual(result.errors, []);
  assert.ok(result.gates.every(g => g.plan === 'NOT DECIDABLE' && g.status === 'NOT DECIDABLE'));
});
