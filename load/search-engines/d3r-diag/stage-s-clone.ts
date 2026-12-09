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

type Interrupt = 'SIGINT' | 'SIGTERM';

export function stageSClone(fixture: Fixture, record: (event: unknown) => void, run = ownerSql,
  onInterrupt?: (signal: Interrupt, errors: string[]) => void) {
  const target = {...fixture, database: 'd3r_diag_s_' + randomBytes(8).toString('hex')};
  assertStageSTarget(fixture, target);
  // A timed-out Docker client can leave FILE_COPY running in PostgreSQL.
  // The session lock makes DROP wait for that CREATE to finish or roll back.
  const admin = (sql: string) => run(fixture,
    `SELECT pg_advisory_lock(hashtextextended('${target.database}', 0));\n${sql}`, 'postgres');
  const mutate = (sql: string) => {
    assertStageSTarget(fixture, target);
    return run(target, `SELECT 1 / (current_database() = '${target.database}')::int;\n${sql}`);
  };
  const options = termReloptions(fixture, run);
  assertAutovacuumDisabled(options);
  record({kind: 'fixture-reloptions', options});
  record({kind: 'stage-s-clone', database: target.database});

  function drop() {
    try {
      assertStageSTarget(fixture, target);
      admin(`DROP DATABASE IF EXISTS "${target.database}" WITH (FORCE);`);
    } finally {
      process.off('SIGINT', sigint);
      process.off('SIGTERM', sigterm);
    }
  }

  function dropAfterFailure(error: unknown): never {
    try {
      drop();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `${String(error)}. Clone cleanup failed: ${String(cleanupError)}`);
    }
    throw error;
  }

  function interrupt(signal: Interrupt, code: number) {
    const errors: string[] = [];
    try {
      drop();
    } catch (error) {
      errors.push(`Clone cleanup failed: ${String(error)}`);
      console.error(errors[0]);
    }
    try {
      onInterrupt?.(signal, errors);
    } catch (error) {
      console.error(String(error));
    } finally {
      process.exit(code);
    }
  }
  const sigint = () => interrupt('SIGINT', 130);
  const sigterm = () => interrupt('SIGTERM', 143);
  process.on('SIGINT', sigint);
  process.on('SIGTERM', sigterm);
  try {
    admin(`CREATE DATABASE "${target.database}" TEMPLATE "${fixture.database}" STRATEGY FILE_COPY;`);
  } catch (error) {
    dropAfterFailure(error);
  }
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
    drop,
    dropAfterFailure,
  };
}
