import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { measureReads, readCells } from './reads.ts';
import { argsQuery, sparse } from './sql.ts';
import { oracleDifferences } from './paired-rules.ts';

const fixedChannel = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const otherChannel = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const baselines = [{ initial_seq: 10, read_ordinal: 1, read_own_ordinal: 0 }];

async function readTrial(dir: string, extraOrdinals = [0, 0]) {
  const timedCommands: string[] = [];
  const timedCommandsBeforeFetch: number[] = [];
  const preparedStatements = ['counts', 'projection'].map(name => ({ name, generic_plans: 0, custom_plans: 0 }));
  let marked = false;
  function session() {
    let snapshot: string | undefined;
    return { async query(sql: string) {
      if (sql.includes('DECLARE unread_topic_positions')) {
        assert.match(sql, /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/);
        assert.match(sql, /json_build_array\(channel_id, member_id, topic_id, read_seq::text, read_ordinal::text, read_own_ordinal::text\)/);
        assert.match(sql, /ORDER BY channel_id, member_id, topic_id/);
        const seq = marked ? 20 : 10;
        const ordinal = 1 + Number(marked) + extraOrdinals[0];
        const own = Number(marked) + extraOrdinals[1];
        snapshot = JSON.stringify([fixedChannel, 'member', 'topic', String(seq), String(ordinal), String(own)]);
      }
      if (sql.startsWith('FETCH FORWARD')) {
        timedCommandsBeforeFetch.push(timedCommands.length);
        const rows = snapshot ?? '';
        snapshot = undefined;
        return rows;
      }
      if (sql.includes(sparse)) marked = true;
      if (sql.includes(argsQuery)) return JSON.stringify({
        org: 'org', member: 'member', revision: 0, channel: fixedChannel, w: 30, channels: `{${fixedChannel},${otherChannel}}`,
      });
      if (sql.includes('FROM channel_read_positions')) return JSON.stringify(baselines);
      if (sql.includes('jsonb_agg(to_jsonb(q)')) {
        return JSON.stringify(sql.includes(' AS projected') ? [{ channel: sql.includes(otherChannel) ? otherChannel : fixedChannel }] : []);
      }
      if (sql.includes('EXPLAIN')) {
        const commands = [...sql.matchAll(/force_(custom|generic)_plan'.*?EXECUTE (counts|projection)([^;]+);/g)];
        return commands.map(([command, mode, name]) => {
          timedCommands.push(command);
          const statement = preparedStatements.find(statement => statement.name === name);
          assert.ok(statement);
          statement[mode === 'custom' ? 'custom_plans' : 'generic_plans']++;
          return JSON.stringify([{ 'Execution Time': 1, Plan: { 'Node Type': 'Result' } }]);
        }).join('\n');
      }
      if (sql.includes('FROM pg_prepared_statements')) {
        assert.match(sql, /SELECT name, generic_plans, custom_plans FROM pg_prepared_statements/);
        return JSON.stringify(preparedStatements);
      }
      return '';
    } };
  }
  const repetitions = 2;
  const result = await measureReads({ sql: () => '' }, 'test', session(), { operation: 'join', topics: 10, members: 1 },
    10, false, baselines, { sql: { counts: 'SELECT $4 AS counted', projection: 'SELECT $4 AS projected' },
      repetitions, baselineReader: session(), topicPositionPath: stage => join(dir, `${stage}.jsonl.gz`) });
  return { ...result, timedCommands, timedCommandsBeforeFetch, repetitions };
}

function workspace(run: (dir: string) => Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unread-reads-test-'));
    try { await run(dir); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

test('paired oracle retains both Topic ordinals and compares them at each mark stage', workspace(async dir => {
  const { oracle, timedCommandsBeforeFetch } = await readTrial(dir);
  assert.deepEqual(timedCommandsBeforeFetch, [24, 24, 24, 24], 'scan the snapshots after both stages are timed');
  assert.deepEqual(oracle.baselines, baselines);
  assert.deepEqual(oracle['sparse/baselines'], baselines);
  for (const [stage, seq, ordinal, own] of [['baseline', '10', '1', '0'], ['sparse', '20', '2', '1']]) {
    const normalized = gunzipSync(readFileSync(join(dir, `${stage}.jsonl.gz`))).toString();
    assert.deepEqual(JSON.parse(normalized), [fixedChannel, 'member', 'topic', seq, ordinal, own]);
  }
  for (const ordinals of [[1, 0], [0, 1]]) {
    assert.deepEqual(oracleDifferences(oracle, (await readTrial(dir, ordinals)).oracle),
      ['baseline/topic-positions', 'sparse/topic-positions']);
  }
}));

test('paired reads retain all Channel projections and time just the fixed Channel per cell', workspace(async dir => {
  const { oracle, reads, timedCommands, repetitions } = await readTrial(dir);
  for (const stage of ['baseline', 'sparse']) {
    assert.deepEqual(oracle[`${stage}/projection`], [[{ channel: fixedChannel }], [{ channel: otherChannel }]]);
  }
  for (const cell of readCells) {
    assert.equal(reads.filter(r => `${r.stage}/${r.query}/${r.mode}` === cell).length, repetitions, cell);
  }
  for (const sql of timedCommands.filter(sql => sql.includes('EXECUTE projection'))) {
    assert.ok(sql.includes(fixedChannel));
    assert.ok(!sql.includes(otherChannel));
  }
}));

test('paired reads capture both plan counters in the timed session after warming each cell', workspace(async dir => {
  const { readSession } = await readTrial(dir);
  assert.match(readSession?.cacheCondition ?? '', /Warm: one untimed EXPLAIN ANALYZE/);
  assert.deepEqual(readSession?.preparedStatements, [
    { name: 'counts', generic_plans: 6, custom_plans: 6 },
    { name: 'projection', generic_plans: 6, custom_plans: 6 },
  ]);
}));
