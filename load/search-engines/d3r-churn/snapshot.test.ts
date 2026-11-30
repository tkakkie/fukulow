import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { queries } from './design.ts';
import { withSession } from './session.ts';
import { warmSearch } from './snapshot.ts';

test('warm-up retains the failed SQL statement, query ID, SQLSTATE and elapsed time', async t => {
  const destination = mkdtempSync(join(tmpdir(), 'churn-warmup-test-'));
  t.after(() => rmSync(destination, {force: true, recursive: true}));
  const session: typeof withSession = (container, db, app, stage, work) =>
    withSession(container, db, app, stage, work, () => spawn(process.execPath, ['-e', `
      const rl = require('node:readline').createInterface({input: process.stdin});
      let group = 0;
      rl.on('line', line => {
        if (line !== '\\\\echo D3R_QUERY_DONE') return;
        if (++group === 3) {
          process.stderr.end('ERROR:  57014:  canceling statement due to statement timeout\\nDETAIL: private detail',
            () => process.exit(3));
        } else {
          if (group === 2) console.log('[["00000000-0000-4000-8000-000000000001"],true]\\n"test"');
          console.log('D3R_QUERY_DONE');
        }
      });
    `]));
  await assert.rejects(warmSearch('container', destination, 'W1 snapshot', 'SELECT 1', session),
    /execute page: psql SQLSTATE 57014/);
  const raw = readFileSync(join(destination, 'warmup.json'), 'utf8');
  const errors = JSON.parse(raw);
  assert.equal(errors.length, 1);
  const [failure] = errors;
  assert.equal(failure.query, queries[0][0]);
  assert.equal(failure.sweep, 1);
  assert.match(failure.statement, /^EXECUTE d3r_page\(/);
  assert.equal(failure.sqlstate, '57014');
  assert.equal(failure.reason, 'statement_timeout');
  assert.ok(Number.isFinite(failure.elapsedMs) && failure.elapsedMs > 0);
  assert.doesNotMatch(raw, /private detail/);
});
