import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CommandTimeoutError, SqlStatementTimeoutError } from './bench.ts';
import { evidence } from './d3r.test.fixtures.ts';
import { judge } from './d3r/acceptance.ts';
import { productionPath } from './d3r/path.ts';
import { timeQuery } from './d3r/timing.ts';

test('the timed short-query path distinguishes actual rejection, acceptance, SQL error and missing output', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'd3r-timed-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const dest = join(dir, 'short');
  const metrics = {n: 100, p50: 1, p95: 2, p99: 3, tps: 1, wallMs: 5};
  for (const [outcome, verdict] of [['search_query_too_short', 'PASS'], ['accepted', 'FAIL'],
    ['organization_unavailable', 'FAIL'], ['', 'NOT EVALUATED'], ['ERROR: syntax error', 'FAIL']]) {
    const sample = await timeQuery('unused', 'measured', productionPath().page, 'ja1-frequent', '開', true, dest, 20, 5,
      async (_container, _db, script) => {
        assert.match(script, /d3r-outcome :outcome/);
        const sqlError = outcome.startsWith('ERROR:');
        writeFileSync(dest + '.txt', sqlError ? `pgbench: error: client 0 script 0 aborted in command 7 query 0: ${outcome}\n`
          : outcome ? `d3r-outcome ${outcome}\n`.repeat(100) : '');
        if (sqlError) throw new Error('docker pgbench failed; entire run invalid');
        return metrics;
      });
    const recorded = evidence();
    recorded.rounds[0].latencies[0] = sample;
    assert.equal(judge(recorded), verdict, outcome);
  }
  await assert.rejects(timeQuery('unused', 'measured', productionPath().page, 'ja1-frequent', '開', true, dest, 20, 5,
    async () => {
      writeFileSync(dest + '.txt', 'pgbench: error: could not connect to server\n');
      throw new Error('docker pgbench failed; entire run invalid');
    }), /pgbench failed/);
  for (const error of [new SqlStatementTimeoutError('SQL statement_timeout'), new CommandTimeoutError('docker cp timed out'),
    new Error('docker pgbench timed out'), new Error('Invalid benchmark samples')]) {
    await assert.rejects(timeQuery('unused', 'measured', productionPath().page, 'ja1-frequent', '開', true, dest, 20, 5,
      async () => {
        writeFileSync(dest + '.txt', 'pgbench: error: client 0 script 0 aborted in command 7 query 0: ERROR: canceling statement due to statement timeout\n');
        throw error;
      }), actual => actual === error);
  }
});
