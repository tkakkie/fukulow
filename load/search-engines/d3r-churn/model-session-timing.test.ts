import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { modelSessionTiming } from './model-session-timing.ts';

test('MODEL timing reconstructs overlapping sessions, reuse after release and a late SQL failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'churn-model-sessions-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const timing = modelSessionTiming([{kind: 'Edit'}, {kind: 'Delete'}, {kind: 'Edit'}, {kind: 'Delete'}]);
  timing.dispatch(0, 16, 1);
  timing.dispatch(1, 15, 3);
  timing.sql(1, 4, 8);
  timing.release(1, 9, 'ok');
  timing.dispatch(2, 15, 10);
  timing.sql(0, 2, 12);
  timing.release(0, 13, 'ok');
  timing.sql(2, 11, 3_600_000_001);
  timing.release(2, 3_600_000_002, 'sql_error');
  await timing.save(dir);
  const [header, ...rows] = (await readFile(join(dir, 'w2-model-sessions.csv'), 'utf8')).trimEnd().split('\n');
  assert.equal(header, 'slot,kind,sessionId,dispatchUs,sqlSentUs,sqlCompletedUs,releasedUs,outcome');
  const operations = rows.map(row => row.split(','));
  assert.deepEqual(operations.filter(row => row[2] === '15').map(row => [row[0], row[4], row[5], row[6], row[7]]),
    [['1', '4', '8', '9', 'ok'], ['2', '11', '3600000001', '3600000002', 'sql_error']]);
  assert.deepEqual(operations[0], ['0', 'Edit', '16', '1', '2', '12', '13', 'ok']);
  assert.equal(operations.length, 3);
});
