import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import type { Fixture } from './fixture.ts';
import { assertStageSTarget, churnRanges, stageSClone } from './stage-s-clone.ts';
import { tails } from './stage-s-plan.ts';

const fixture = {database: 'w1_fixture', container: 'pg', organization: '00000000-0000-4000-8000-000000000001'} as Fixture;

test('Stage S rejects VACUUM and append targets on the fixture even if it looks like a clone', () => {
  assert.throws(() => assertStageSTarget(fixture, fixture), /never the W1 fixture/);
  const lookalike = {...fixture, database: 'd3r_diag_s_0000000000000001'};
  assert.throws(() => assertStageSTarget(lookalike, lookalike), /never the W1 fixture/);
  assert.throws(() => assertStageSTarget(fixture, {...lookalike, container: 'other'}), /requires its own clone/);
  assert.doesNotThrow(() => assertStageSTarget(fixture, lookalike));
});

test('FILE_COPY detects the disabled fixture reloption and mutations require the same clone setting', () => {
  const history: {target: string; sql: string}[] = [];
  const events: unknown[] = [];
  const run = (target: Fixture, sql: string, database = target.database) => {
    history.push({target: database, sql});
    if (sql.includes('pg_class')) return database === fixture.database ? '["autovacuum_enabled=false"]' : 'null';
    return '';
  };
  const clone = stageSClone(fixture, event => events.push(event), run);
  assert.deepEqual(events[0], {kind: 'fixture-reloptions', options: ['autovacuum_enabled=false']});
  assert.match(history[1].sql, /TEMPLATE "w1_fixture" STRATEGY FILE_COPY/);
  assert.equal(history[1].target, 'postgres');
  assert.throws(() => clone.vacuum(), /Expected autovacuum_enabled=false/);
  assert.throws(() => clone.append(0, 3000), /Expected autovacuum_enabled=false/);
  assert.equal(history.filter(entry => entry.target === fixture.database).length, 1);
  assert.equal(history.some(entry => /VACUUM|generate_series/.test(entry.sql)), false);
  clone.drop();
  assert.deepEqual(history.at(-1), {target: 'postgres', sql:
    `SELECT pg_advisory_lock(hashtextextended('${clone.target.database}', 0));\n` +
    `DROP DATABASE IF EXISTS "${clone.target.database}" WITH (FORCE);`});
});

test('FILE_COPY refuses a fixture without disabled term autovacuum', () => {
  const history: string[] = [];
  assert.throws(() => stageSClone(fixture, () => {}, (_target, sql) => {
    history.push(sql);
    return 'null';
  }), /Expected autovacuum_enabled=false/);
  assert.equal(history.length, 1);
  assert.match(history[0], /FROM pg_class/);
});

test('a failed FILE_COPY attempts a forced drop under the same lock before rethrowing', () => {
  const failure = new Error('psql timed out');
  const commands: string[] = [];
  const listeners = process.listenerCount('SIGINT');
  assert.throws(() => stageSClone(fixture, () => {}, (_target, sql, database) => {
    if (sql.includes('pg_class')) return '["autovacuum_enabled=false"]';
    assert.equal(database, 'postgres');
    commands.push(sql);
    if (sql.includes('CREATE DATABASE')) throw failure;
    return '';
  }), error => error === failure);
  assert.equal(commands.length, 2);
  const [lock, create] = commands[0].split('\n');
  const name = create.match(/^CREATE DATABASE "(d3r_diag_s_[a-f0-9]{16})"/)?.[1];
  assert.ok(name);
  assert.equal(commands[1], `${lock}\nDROP DATABASE IF EXISTS "${name}" WITH (FORCE);`);
  assert.equal(process.listenerCount('SIGINT'), listeners);
});

test('a drop failure preserves the original clone error', () => {
  const failure = new Error('FILE_COPY timed out');
  const cleanupError = new Error('PostgreSQL unavailable');
  const listeners = process.listenerCount('SIGTERM');
  assert.throws(() => stageSClone(fixture, () => {}, (_target, sql) => {
    if (sql.includes('pg_class')) return '["autovacuum_enabled=false"]';
    throw sql.includes('CREATE DATABASE') ? failure : cleanupError;
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [failure, cleanupError]);
    return true;
  });
  assert.equal(process.listenerCount('SIGTERM'), listeners);
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
  test(`${signal} drops the clone before the process exits`, () => {
    const module = new URL('./stage-s-clone.ts', import.meta.url);
    const script = `
      import { stageSClone } from ${JSON.stringify(module.href)};
      stageSClone(${JSON.stringify(fixture)}, () => {}, (_target, sql, database) => {
        if (sql.includes('pg_class')) return '["autovacuum_enabled=false"]';
        console.log(database, sql.split('\\n').at(-1));
        return '';
      }, received => console.log('Interrupted by', received));
      process.kill(process.pid, ${JSON.stringify(signal)});
      setTimeout(() => process.exit(99), 1000);
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {encoding: 'utf8', timeout: 5000});
    assert.equal(result.status, code, result.stderr);
    const [create, drop, interrupted] = result.stdout.trimEnd().split('\n');
    const name = create.match(/^postgres CREATE DATABASE "(d3r_diag_s_[a-f0-9]{16})"/)?.[1];
    assert.ok(name);
    assert.equal(drop, `postgres DROP DATABASE IF EXISTS "${name}" WITH (FORCE);`);
    assert.equal(interrupted, `Interrupted by ${signal}`);
  });
}

test('churn ranges extend the full fixture without gaps or extra levels', () => {
  let end = 180_000;
  for (const [index, tail] of tails.entries()) {
    const ranges = churnRanges(tails[Math.max(0, index - 1)], tail);
    for (const {lo, hi} of ranges) {
      assert.equal(lo, end + 1);
      assert.ok(hi - lo + 1 <= 18_000);
      end = hi;
    }
    assert.equal(end, 180_000 + tail);
  }
});
