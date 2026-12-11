import { pointId, type CPoint } from './c-fixture.ts';
import { cOrder, compareOracles, type Arm } from './c-gates.ts';
import type { CostTrial } from './c-cost-trial.ts';

export const costLabel = 'DIAGNOSTIC / NOT EVIDENCE';

export function costReport(point: CPoint, index: number, revision: string, capSeconds: number,
    trials: Partial<Record<Arm, CostTrial>>, complete: boolean) {
  const order = cOrder(index, 0);
  const arms = order.flatMap(arm => trials[arm] ? [{ arm, ...trials[arm].metrics }] : []);
  const eager = trials.eager?.oracle;
  const c = trials.c?.oracle;
  return { label: costLabel, point: pointId(point), revision, capSeconds, complete, order, arms,
    oracleDifferences: eager && c ? compareOracles({ ...point, lifecycle: false }, eager, c, false) : null };
}
