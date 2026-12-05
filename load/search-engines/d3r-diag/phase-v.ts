import { ownerSql, type Fixture } from './fixture.ts';
import type { Measurement } from './measurement.ts';
import type { Output } from './output.ts';
import { cloneOrder, seed, type Cell } from './plan.ts';

export async function phaseV(context: Measurement, fixture: Fixture, cells: Cell[], sufficient: boolean, output: Output) {
  if (!sufficient) return {status: 'NOT RUN', reason: 'Free disk below 1.5× database size plus 50 GB'};
  const database = `d3r_diag_v_${process.pid}`;
  ownerSql(fixture, `CREATE DATABASE "${database}" TEMPLATE "${fixture.database}";`, 'postgres');
  try {
    ownerSql(fixture, 'VACUUM (ANALYZE FALSE) public.message_search_terms;', database);
    const order = cloneOrder.map(cycle => cycle.filter(c => cells.some(cell => cell.query === c.query && cell.a)));
    output.event({kind: 'phase-v-order', seed, order});
    for (const [index, cycle] of order.entries()) {
      context.host(`Phase V cycle ${index + 1}`);
      for (const cell of cycle) {
        await context.measure(cell, 'P', index + 1, 'V', {...fixture, database});
        await context.measure(cell, 'A', index + 1, 'V', {...fixture, database});
      }
    }
    return {status: 'completed'};
  } finally {
    ownerSql(fixture, `DROP DATABASE "${database}";`, 'postgres');
  }
}
