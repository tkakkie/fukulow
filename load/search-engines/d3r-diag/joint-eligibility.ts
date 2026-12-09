import type { Census } from './census.ts';
import { criteria, productionPerCycle } from './joint-criteria.ts';
import type { JointExactness } from './joint-exactness.ts';
import type { Fixture } from './fixture.ts';
import type { observeJoint } from './joint-observations.ts';
import { candidates } from './joint-pages.ts';
import { jointCells, jointId, misses } from './joint-plan.ts';
import { cycles } from './plan.ts';
import { allPresent } from './validity.ts';
import { all, type Evidence, type Gate } from './joint-verdict.ts';

const gate = (value: boolean): Gate => value ? 'PASS' : 'FAIL';
const count = (r: {ok: boolean}[]) => ({ok: r.filter(x => x.ok).length, diff: r.filter(x => !x.ok).length});
const id = ({suite, id, scope}: Pick<JointExactness, 'suite' | 'id' | 'scope'>) => `${suite}/${id}/${scope}`;
const complete = productionPerCycle * cycles;

export function jointEligibility(fixture: Fixture, census: Census, observed: ReturnType<typeof observeJoint>,
  controls: JointExactness[], winners: Record<typeof candidates[number], string>) {
  const historical = fixture.a4.map(c => id({...c, suite: 'A4'}));
  const censusIds = census.queries.map(c => id({...c, suite: 'census'}));
  const coverage = (variant: JointExactness['variant'], keys: string[]) =>
    allPresent(keys, controls.filter(record => record.variant === variant).map(id));
  const covered = coverage('V1', [...historical, ...censusIds]) && coverage('V0', historical) &&
    candidates.every(arm => coverage(arm, [...historical, ...censusIds]));
  const errors = [];
  if (!covered || controls.some(r => r.variant === 'Vf')) errors.push('Missing, unexpected or duplicate exactness record');
  if (controls.some(r => r.variant === 'V1' && !r.ok)) errors.push('V1 exactness failure');
  if (!allPresent(jointCells.map(jointId), observed.cells.map(c => c.id))) errors.push('Missing, unexpected or duplicate observed cell');
  const a4 = (arm: JointExactness['variant']) => count(controls.filter(r => r.variant === arm && r.suite === 'A4'));
  const v0 = a4('V0');
  const anchors = all(observed.cells.filter(c => c.arm === 'V0').map(c => c.a3));
  // Reference timeouts belong to the timing gates. Completed reference plans still constrain eligibility.
  const references = observed.cells.filter(c => c.arm === 'V0' || c.arm === 'V1' || c.arm === 'Vf');
  const referencePlans = gate(!references.some(c => c.a3 === 'FAIL' || c.planCheck === 'FAIL'));
  const fingerprint = all(references.map(c => c.fingerprint));
  const gates = candidates.map(arm => {
    const cells = observed.cells.filter(c => c.arm === arm);
    const anchor = cells.find(cell => cell.id === `T1-224-${arm}`);
    const counts = a4(arm);
    const parity = count(controls.filter(r => r.variant === arm && r.suite === 'census'));
    const a1 = gate(cells.find(cell => cell.id === `T4a-224-${arm}`)?.complete === complete);
    const a2 = anchor?.complete !== complete || winners[arm] !== criteria.a2.winner ? 'FAIL' : !anchor.counters ? 'NOT DECIDABLE'
      : gate(anchor.counters.driving === criteria.a2.driving && anchor.counters.probes === criteria.a2.probes &&
        anchor.counters.visits === criteria.a2.visits);
    const a3 = all([anchors, ...cells.map(c => c.a3)]);
    const plan = all([referencePlans, fingerprint, ...cells.map(c => c.planCheck)]);
    const a4Gate = gate(v0.ok === criteria.a4.cases && v0.diff === 0 && counts.ok === criteria.a4.cases && counts.diff === 0 &&
      parity.ok === censusIds.length && parity.diff === 0);
    const empty = misses.every(({query, scope}) => controls.some(record => record.variant === arm &&
      record.suite === 'census' && record.id === query && record.scope === scope && record.ok &&
      record.rows.length === 1 && record.rows[0] === 0));
    return {arm, a1, a2, a3, plan, a4: a4Gate, v0, a4Counts: counts, censusParity: parity, empty,
      status: all([a1, a2, a3, a4Gate, plan])};
  });
  const evidence: Omit<Evidence, 'leak'> = {
    timings: observed.timings, eligibility: Object.fromEntries(gates.map(g => [g.arm, g.status])) as Evidence['eligibility'],
    empty: {'V2+absence': gates[1].empty, Full: gates[2].empty},
  };
  return {errors, evidence, gates};
}
