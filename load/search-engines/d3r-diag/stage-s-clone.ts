import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fixtureSize } from '../../diag-621/w1-fixture/build.ts';
import { ownerSql, type Fixture } from './fixture.ts';
import type { Tail } from './stage-s-plan.ts';

const {churnBatches, churnBatchSize} = fixtureSize('full');
const lastFixtureSend = churnBatches * churnBatchSize;
const cloneName = /^d3r_diag_s_[a-f0-9]{16}$/;

export function assertStageSTarget(fixture: Fixture, target: Fixture) {
  assert.ok(target.container === fixture.container && target.database !== fixture.database &&
    cloneName.test(target.database), 'Stage S mutation requires its own clone, never the W1 fixture');
}

export function assertAutovacuumDisabled(reloptions: string[] | null) {
  assert.deepEqual(reloptions?.filter(option => option.startsWith('autovacuum_enabled=')),
    ['autovacuum_enabled=false'], 'Expected autovacuum_enabled=false on message_search_terms');
}

export function termReloptions(target: Fixture, run = ownerSql): string[] | null {
  return JSON.parse(run(target, `SELECT coalesce(to_json(reloptions), 'null'::json) FROM pg_class
    WHERE oid = 'public.message_search_terms'::regclass;`));
}

export function churnRanges(previous: Tail, next: Tail) {
  assert.ok(next >= previous);
  const ranges = [];
  for (let lo = lastFixtureSend + previous + 1; lo <= lastFixtureSend + next; lo += churnBatchSize) {
    ranges.push({lo, hi: Math.min(lastFixtureSend + next, lo + churnBatchSize - 1)});
  }
  return ranges;
}

export function stageSClone(fixture: Fixture, record: (event: unknown) => void, run = ownerSql) {
  const target = {...fixture, database: 'd3r_diag_s_' + randomBytes(8).toString('hex')};
  assertStageSTarget(fixture, target);
  const admin = (sql: string) => run(fixture, sql, 'postgres');
  const mutate = (sql: string) => {
    assertStageSTarget(fixture, target);
    return run(target, `SELECT 1 / (current_database() = '${target.database}')::int;\n${sql}`);
  };
  const options = termReloptions(fixture, run);
  assertAutovacuumDisabled(options);
  record({kind: 'fixture-reloptions', options});
  record({kind: 'stage-s-clone', database: target.database});
  // The name is recorded before FILE_COPY, which can outlive an interrupted client.
  admin(`CREATE DATABASE "${target.database}" TEMPLATE "${fixture.database}" STRATEGY FILE_COPY;`);
  return {
    target,
    vacuum() {
      const inherited = termReloptions(target, run);
      record({kind: 'clone-reloptions', inherited});
      assertAutovacuumDisabled(inherited);
      mutate('VACUUM (ANALYZE FALSE) public.message_search_terms;');
    },
    append(previous: Tail, next: Tail) {
      if (previous === next) return;
      assertAutovacuumDisabled(termReloptions(target, run));
      const churn = readFileSync(new URL('../../diag-621/w1-fixture/30-churn.sql', import.meta.url), 'utf8');
      for (const {lo, hi} of churnRanges(previous, next)) {
        const output = mutate(`\\set lo ${lo}\n\\set hi ${hi}\n${churn}\n\\echo :ROW_COUNT`);
        const terms = Number(output.split('\n').at(-1));
        assert.ok(Number.isSafeInteger(terms) && terms > 0, 'The churn batch did not append terms');
        const id = (i: number) => `'00000000-0000-4000-8000-${(5_000_000 + i).toString(16).padStart(12, '0')}'`;
        const sends = Number(run(target, `SELECT count(*) FROM public.messages
          WHERE organization_id = '${fixture.organization}' AND id BETWEEN ${id(lo)} AND ${id(hi)};`));
        assert.equal(sends, hi - lo + 1, 'Churn batch did not insert the scheduled Sends');
        record({kind: 'stage-s-append', lo, hi, sends, terms});
      }
    },
    drop() {
      assertStageSTarget(fixture, target);
      admin(`DROP DATABASE "${target.database}";`);
    },
  };
}
