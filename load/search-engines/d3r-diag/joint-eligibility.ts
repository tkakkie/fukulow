import type { Census } from './census.ts';
import type { JointExactness } from './joint-exactness.ts';
import type { Fixture } from './fixture.ts';
import type { observeJoint } from './joint-observations.ts';
import { candidates } from './joint-pages.ts';
import { misses } from './joint-plan.ts';
import { allPresent } from './validity.ts';
import { all, type Evidence, type Gate } from './joint-verdict.ts';

const gate = (value: boolean): Gate => value ? 'PASS' : 'FAIL';
const count = (r: {ok: boolean}[]) => ({ok: r.filter(x => x.ok).length, diff: r.filter(x => !x.ok).length});
const id = ({suite, id, scope}: Pick<JointExactness, 'suite' | 'id' | 'scope'>) => `${suite}/${id}/${scope}`;
// #1320 A3: the typical (T1) and heavy (T4a) cases.
const v0Anchors = ['T1-224-V0', 'T4a-224-V0'];

export function jointEligibility(fixture: Fixture, census: Census, observed: ReturnType<typeof observeJoint>,
  controls: JointExactness[], winners: Record<typeof candidates[number], string>) {
  const historical = fixture.a4.map(c => id({...c, suite: 'A4'}));
  const censusIds = census.queries.map(c => id({...c, suite: 'census'}));
  const coverage = (variant: JointExactness['variant'], keys: string[]) =>
    allPresent(keys, controls.filter(record => record.variant === variant).map(id));
  const covered = coverage('V1', [...historical, ...censusIds]) && coverage('V0', historical) &&
    candidates.every(arm => coverage(arm, [...historical, ...censusIds]));
  const errors = !covered ? ['Missing, unexpected or duplicate exactness record'] :
    controls.some(r => r.variant === 'V1' && !r.ok) ? ['V1 exactness failure'] : [];
  const a4 = (arm: JointExactness['variant']) => count(controls.filter(r => r.variant === arm && r.suite === 'A4'));
  const v0 = a4('V0');
  const anchors = all(observed.cells.filter(c => v0Anchors.includes(c.id)).map(c => c.planAndCounters));
  // Reference timeouts belong to the timing gates. Completed reference plans still constrain eligibility.
  const referencePlans = gate(!observed.cells.some(c =>
    !candidates.some(arm => arm === c.arm) && c.planAndCounters === 'FAIL'));
  const gates = candidates.map(arm => {
    const cells = observed.cells.filter(c => c.arm === arm);
    const anchor = cells.find(cell => cell.id === `T1-224-${arm}`);
    const counts = a4(arm);
    const parity = count(controls.filter(r => r.variant === arm && r.suite === 'census'));
    const a1 = gate(cells.find(cell => cell.id === `T4a-224-${arm}`)?.complete === 12);
    const a2 = anchor?.complete !== 12 || winners[arm] !== 'api' ? 'FAIL' : !anchor.counters ? 'NOT DECIDABLE'
      : gate(anchor.counters.driving === 4704 && anchor.counters.probes === 2490 && anchor.counters.visits === 21);
    const a3 = all([anchors, ...cells.map(c => c.a3)]);
    const plan = all([referencePlans, ...cells.map(c => c.planCheck)]);
    const a4Gate = gate(v0.ok === 66 && v0.diff === 0 && counts.ok === 66 && counts.diff === 0 &&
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
