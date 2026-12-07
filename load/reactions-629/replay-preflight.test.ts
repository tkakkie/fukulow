import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReplayArm } from './arm-provenance.ts';
import { binarySha256, candidate, mockArmRuntime } from './fixtures/arm-runtime.ts';
import { observation } from './fixtures/statement-observation.ts';
import { prepareReplayBlock } from './replay-preflight.ts';

const image = 'sha256:' + 'b'.repeat(64);
const startedAt = '2026-12-06T00:00:00Z';
const id = 'd'.repeat(64);
const stack = { app: 'app', db: 'db', network: 'replay' };
const db = {
  Id: 'fixed-db-id', State: { Running: true }, Config: { Env: [] },
  NetworkSettings: { Networks: { replay: { NetworkID: 'network-id', Aliases: ['db'] } } },
};
const observed = observation('B');

test('rechecks app identity and start time before timing and when judging the bracket', async t => {
  let running = { id, image, startedAt, running: true };
  let completed = false;
  let durationLogging = '-1';
  mockArmRuntime(t, (args, sql) => {
    if (args[0] === 'container') {
      if (args[3] !== '{{json .}}') {
        assert.equal(args[4], stack.app);
        return JSON.stringify(running);
      }
      return JSON.stringify(args[4] === stack.db ? db : {
        ...db, Id: running.id, Config: { Env: ['DATABASE_URL=postgres://api@db/fukulow'] },
      });
    }
    if (args[2] === 'sha256sum') {
      assert.equal(args[1], running.id);
      return binarySha256 + '  /proc/1/exe';
    }
    assert.equal(args[2], db.Id);
    if (sql.trim() === 'SHOW log_min_duration_statement;') return durationLogging;
    if (sql.includes("'privileged'")) return JSON.stringify({ ...observed, privileged: true });

    return JSON.stringify({
      instance: observed.instance, dbid: observed.dbid, dealloc: 0, statementsReset: null, databaseReset: null,
      entries: observed.entries.map(({ query, calls, ...key }, index) => ({
        ...key, statsSince: 'before', calls: calls + Number(completed && index < 5),
        sharedHit: 1, sharedRead: 0, sharedDirtied: 0, sharedWritten: 0,
        localHit: 0, localRead: 0, localDirtied: 0, localWritten: 0, tempRead: 0, tempWritten: 0,
      })),
    });
  });
  const block = await prepareReplayBlock({
    arm: 'B', candidate, build: buildReplayArm('B', candidate), stack, cell: 'a',
    fixture: { base: '1'.repeat(64) }, observerRole: 'observer', refillRole: 'refill', purgerRole: 'purger',
  }, evidence => {
    assert.equal(evidence.provenance.container, id);
    assert.equal(evidence.provenance.startedAt, startedAt);
  });
  const before = block.before('rest-50', {});
  completed = true;
  const after = block.after({});
  assert.equal(block.judge('rest-50', 1, before, after).status, 'PASS');

  for (const setting of ['0', '10ms', '']) {
    durationLogging = setting;
    assert.throws(() => block.before('rest-50', {}), /duration logging must be off/);
    assert.throws(() => block.after({}), /duration logging must be off/);
  }
  durationLogging = '-1';

  for (const change of [{ startedAt: '2026-12-06T00:01:00Z' }, { id: 'e'.repeat(64) }]) {
    running = { id, image, startedAt, running: true, ...change };
    assert.throws(() => block.before('rest-50', {}), /Replay arm changed since preflight/);
    assert.deepEqual(block.judge('rest-50', 1, before, after), {
      status: 'INVALID', reason: 'replay arm failed verification after timing',
    });
  }
});
