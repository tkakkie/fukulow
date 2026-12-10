import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { costTrial } from './c-cost-trial.ts';
import { cMatrix } from './c-fixture.ts';
import { normalizedParents } from './c-reads.ts';
import { begin, beginWithTimeout } from './sql.ts';

const runtimeRole = '{"user":"fukulow_app","bypass":false,"super":false,"owns":0,"trackFunctions":"none"}';

test('the shared transaction retains 850s and cost omits the statement timeout', () => {
  const transaction = beginWithTimeout(null);
  assert.match(begin, /SET LOCAL statement_timeout='850s'; SET LOCAL lock_timeout='840s';$/);
  assert.equal(transaction, begin.replace("SET LOCAL statement_timeout='850s'; ", ''));
});

for (const phase of ['fixture-seed', 'access-mutation'] as const) {
  test(`cost deadline cancels the owned fixture backend during ${phase}`, async () => {
    let now = 0;
    let expire: (() => void) | undefined;
    const events: string[] = [];
    const db = {
      name: 'owned-container',
      clone(name: string, source: string) { events.push(`clone ${name} from ${source}`); },
      cancel(name: string) { events.push(`cancel ${name}`); },
      drop(name: string) { events.push(`drop ${name}`); },
    };
    const point = cMatrix(false)[24];
    let ready!: () => void;
    const pending = new Promise<void>(resolve => { ready = resolve; });
    const trial = costTrial(db, point, 'fixture SQL', 'eager', { counts: '', projection: '', newer: '' }, 5,
      () => assert.fail('read oracle must be skipped'), {
        now: () => now,
        schedule(ms, callback) {
          assert.equal(ms, 5000);
          expire = callback;
          return () => events.push('clear timer');
        },
      }, (container, name, role, signal) => {
        assert.equal(container, db.name);
        assert.equal(name, 'c_plan_trial');
        return {
          async query(sql) {
            assert.doesNotMatch(sql, /statement_timeout/);
            if (role === 'postgres') {
              assert.equal(sql, 'fixture SQL');
              if (phase === 'access-mutation') {
                now = 1000;
                return '';
              }
            } else if (sql.includes('FROM pg_roles')) {
              return runtimeRole;
            } else {
              assert.match(sql, /lock_timeout='840s';UPDATE channels SET visibility='public'.*COMMIT;/);
            }
            return new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              ready();
            });
          },
          async close() { events.push(`close ${role}`); },
        };
      });
    await pending;
    now = 5000;
    assert.ok(expire);
    expire();
    assert.deepEqual(await trial, { metrics: {
      outcome: 'cap-reached', elapsedMs: 5000, cappedDuring: phase,
      fixtureSeedMs: phase === 'fixture-seed' ? 5000 : 1000,
      accessMutationMs: phase === 'access-mutation' ? 4000 : null,
      topicReadPositionsAfter: null, topicReadPositionsWritten: null,
    } });
    assert.deepEqual(events, ['clone c_plan_trial from c_base', 'cancel c_plan_trial', 'clear timer',
      'close postgres', ...(phase === 'access-mutation' ? ['close fukulow_app'] : []), 'drop c_plan_trial']);
  });
}

for (const outcome of ['completed', 'cap-reached', 'cancel failed'] as const) {
  test(`cost trial reports ${outcome} at oracle finalization`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'c-cost-trial-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const events: string[] = [];
    const cancelError = new Error('cancel failed');
    const db = {
      name: 'owned-container',
      clone(name: string, source: string) { events.push(`clone ${name} from ${source}`); },
      cancel(name: string) {
        events.push(`cancel ${name}`);
        if (outcome === 'cancel failed') throw cancelError;
      },
      drop(name: string) { events.push(`drop ${name}`); },
    };
    let expire!: () => void;
    let ticks = 0;
    let capped = false;
    const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const rowCounts = { after: 12, written: 10 };
    const trial = costTrial(db, cMatrix(true)[0], 'fixture SQL', 'eager',
      { counts: 'SELECT 1', projection: 'SELECT 2', newer: 'SELECT 3' }, 5, stage => join(dir, `${stage}.jsonl.gz`), {
        now() {
          // The fifth clock read finalizes elapsed time after oracle collection.
          if (++ticks === 5 && outcome !== 'completed') {
            capped = true;
            expire();
          }
          return capped ? 5000 : (ticks - 1) * 100;
        },
        schedule(_, callback) {
          expire = callback;
          return () => events.push('clear timer');
        },
      }, () => ({
        async query(sql) {
          assert.doesNotMatch(sql, /statement_timeout|EXPLAIN/);
          if (sql.includes('FROM pg_roles')) return runtimeRole;
          if (sql.includes("json_build_object('after'")) return JSON.stringify(rowCounts);
          if (sql.includes("json_build_object('org'")) {
            return JSON.stringify({ org: id, member: id, revision: 0, channel: id, channels: `{${id}}`, w: 20 });
          }
          if (sql.includes(normalizedParents)) return '[{"read_seq":10}]';
          if (sql.includes('FROM (SELECT 1) q')) return '[{"unread_count":2}]';
          if (sql.includes('FROM (SELECT 2) q')) return '[{"last_seq":11}]';
          return '';
        },
        async close() { events.push('close session'); },
      }));

    if (outcome === 'cancel failed') {
      await assert.rejects(trial, { message: 'could not cancel the cost arm backends', cause: cancelError });
    } else {
      const { metrics, oracle } = await trial;
      assert.deepEqual(metrics, {
        outcome, elapsedMs: outcome === 'completed' ? 400 : 5000, cappedDuring: outcome === 'completed' ? null : 'oracle',
        fixtureSeedMs: 100, accessMutationMs: 100, topicReadPositionsAfter: rowCounts.after,
        topicReadPositionsWritten: rowCounts.written,
      });
      if (outcome === 'completed') {
        assert.deepEqual(oracle?.['baseline/parents'], [{ read_seq: 10 }]);
        assert.deepEqual(oracle?.['baseline/counts'], [[{ unread_count: 2 }]]);
        assert.deepEqual(oracle?.['sparse/projection'], [[{ last_seq: 11 }]]);
        for (const stage of ['baseline', 'sparse']) {
          assert.deepEqual(oracle?.[`${stage}/topic-positions`], {
            bytes: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          });
        }
      } else {
        assert.equal(oracle, undefined);
      }
    }
    assert.deepEqual(events, ['clone c_plan_trial from c_base', ...(outcome === 'completed' ? [] : ['cancel c_plan_trial']),
      'clear timer', 'close session', 'close session', 'close session', 'drop c_plan_trial']);
  });
}
