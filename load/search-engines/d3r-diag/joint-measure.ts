import assert from 'node:assert/strict';
import { execute, prepare } from './arguments.ts';
import { runBlock } from './blocks.ts';
import { queryAt, type Census } from './census.ts';
import type { Fixture } from './fixture.ts';
import { cacheController, hostCheck, type ColdProof } from './host.ts';
import { searchAccess, verifyJointCensus } from './joint-fixture.ts';
import { candidates, type Arm } from './joint-pages.ts';
import { jointCold, type JointBlock } from './joint-observations.ts';
import { jointId, jointOrder } from './joint-plan.ts';
import type { Output } from './output.ts';
import { appQuery, withPsql } from './psql.ts';
import { visibility } from './stats.ts';
import { clean, stableVisibility } from './validity.ts';
import { selectionSql } from './variants.ts';

export function jointHost(fixture: Fixture, session: string, output: Output, at: string) {
  const host = hostCheck(fixture, session);
  output.event({kind: 'host', at, ...host});
  assert.ok(clean(host), `Host check failed: ${at}`);
}

export const jointVisibility = (fixture: Fixture) => ({
  terms: visibility(fixture),
  messages: visibility(fixture, 'messages'),
});
export function checkJointVisibility(start: ReturnType<typeof jointVisibility>, fixture: Fixture, output: Output) {
  const now = jointVisibility(fixture);
  output.event({kind: 'visibility', now});
  assert.ok(stableVisibility(start.terms, now.terms) && stableVisibility(start.messages, now.messages),
    'Search-table visibility map, vacuum counters or stats reset changed');
}

export async function t1Winners(fixture: Fixture, pages: Record<Arm, string>, census: Census) {
  const t1 = queryAt(census, 'T1', 224);
  return (await withPsql(fixture, async query => {
    const winners = [];
    for (const arm of candidates) {
      const statement = execute(fixture, t1.scope, t1.tokens, t1.ranked, arm);
      const term = await appQuery(query, fixture, `${prepare(selectionSql(pages, arm), arm)}
        ${statement};\nDEALLOCATE diag_page;`);
      winners.push([arm, term] as const);
    }
    return Object.fromEntries(winners) as Record<typeof candidates[number], string>;
  })).result;
}

export async function measureJoint(fixture: Fixture, pages: Record<Arm, string>, data: Census, session: string, output: Output,
  start: ReturnType<typeof jointVisibility>) {
  const cache = cacheController(fixture, session, () => searchAccess(fixture));
  const records: JointBlock[] = [];
  try {
    for (const [index, order] of jointOrder.entries()) {
      const cycle = index + 1;
      jointHost(fixture, session, output, `cycle ${cycle}`);
      for (const cell of order) {
        const datum = queryAt(data, cell.query, cell.scope);
        for (const block of ['P', 'T'] as const) {
          const slot = `${jointId(cell)}/${cycle}/${block}`;
          let proof: ColdProof = {restarted: false, dropped: false};
          await cache.cold(block === 'T', result => {
            proof = result;
            output.event({kind: 'cache', slot, proof});
          });
          const measured = await runBlock(fixture, pages, cell, datum, block, false, postmaster => {
            assert.ok(jointCold(proof, postmaster), `Failed cold proof: ${slot}`);
          }, true);
          const record = {cell, cycle, block, data: measured.result, proof};
          records.push(record);
          output.event({kind: 'block', ...record, wallMs: measured.dockerExecWallMs});
        }
      }
      await verifyJointCensus(fixture, data, true);
      checkJointVisibility(start, fixture, output);
      output.event({kind: 'census-verified', cycle});
    }
  } finally {
    cache.restore();
  }
  jointHost(fixture, session, output, 'end');
  checkJointVisibility(start, fixture, output);
  return records;
}
