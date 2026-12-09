import assert from 'node:assert/strict';
import test from 'node:test';
import { report1394 } from './report-1394.ts';
import { report1395 } from './report-1395.ts';
import { checkedSession } from './session-status.ts';

for (const [issue, valid1394, valid1395, status, exitCode] of [
  ['passing checks', 'VALID', 'VALID', 'completed', 0],
  [1394, 'INVALID', 'VALID', 'INVALID', 1],
  [1395, 'VALID', 'INVALID', 'INVALID', 1],
  [undefined, 'INVALID', 'INVALID', 'INVALID', 1],
] as const) {
  test(`session status for ${issue ?? 'a shared infrastructure failure'}`, () => {
    const checks = [{name: 'check', ok: issue === 'passing checks', issue: typeof issue === 'number' ? issue : undefined}];
    const summary = checkedSession(checks);
    assert.deepEqual(summary, {valid: exitCode === 0, status, exitCode, issueValidity: {1394: valid1394, 1395: valid1395}});
    assert.equal(report1394([], [], {}, valid1394 === 'VALID', [], {status: 'eligible'}).verdict,
      valid1394 === 'VALID' ? 'NOT EVALUATED' : 'INVALID');
    assert.equal(report1395([], valid1395 === 'VALID').verdict, valid1395 === 'VALID' ? 'DIAGNOSTIC' : 'INVALID');
  });
}
