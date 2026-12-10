import assert from 'node:assert/strict';
import test from 'node:test';
import { costTrial } from './c-cost-trial.ts';
import { cMatrix } from './c-fixture.ts';
import { begin, beginWithTimeout } from './sql.ts';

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
              return '{"user":"fukulow_app","bypass":false,"super":false,"owns":0,"trackFunctions":"none"}';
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
