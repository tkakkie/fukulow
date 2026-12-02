import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { thresholds } from '../../slice5/config.ts';
import { finalizeRepeat } from './p2-finalize.ts';
import { p2Label, p2Order } from './p2-repeat.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), '515-repeat-finalize-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, 'out'), chain = join(root, 'chain');
  mkdirSync(chain);
  const writeJSON = (base: string, name: string, value: unknown) => writeFileSync(join(base, name), JSON.stringify(value));
  const session = { id: 'session-1', outcome: 'done', hostBusy: 'released', workloadProblems: [],
    jobs: [{ name: 'job', out, exit: 0 }] };
  const metadata = { launcherSession: 'session-1', launcherJob: 'job', p2Repeat: true, mode: 'probe' };
  const status = { mode: 'probe', outcome: 'success', validity: 'PENDING_LAUNCHER', complete: p2Order.map(w => w.id) };
  writeJSON(chain, 'session.json', session);
  return { out, chain, session, metadata, status, writeJSON,
    initialize(p95: number) {
      if (!existsSync(out)) mkdirSync(out);
      writeJSON(out, 'metadata.json', metadata);
      writeJSON(out, 'status.json', status);
      for (const window of p2Order) {
        const dir = join(out, window.id);
        if (!existsSync(dir)) mkdirSync(dir);
        writeJSON(dir, 'summary.json', { arm: window.arm, windowId: window.id, verifiedCommits: 2000,
          appPhasesMs: { commit: { p95: window.arm === 'R' ? p95 : 1 } } });
      }
    },
    report: () => JSON.parse(readFileSync(join(out, 'comparison.json'), 'utf8')),
  };
}

test('a completed launcher session publishes only a diagnostic reading and cannot change #515 thresholds', t => {
  const f = fixture(t);
  const original = { ...thresholds };
  for (const [p95, label] of [[3, 'reproduced'], [1, 'not reproduced']] as const) {
    f.initialize(p95);
    assert.equal(finalizeRepeat(f.out, f.chain, 'probe'), true);
    const report = f.report();
    assert.equal(report.reading, label);
    if (label === 'not reproduced') assert.equal(report.interpretation, 'R-specific tail not shown');
    assert.equal(report.classification, p2Label);
    assert.equal(report.evidence, false);
    assert.equal(report.thresholds, undefined);
    assert.deepEqual(thresholds, original);
    assert.match(readFileSync(join(f.out, 'comparison.md'), 'utf8'), /DIAGNOSTIC \/ NOT EVIDENCE/);
  }
});

test('launcher STOP invalidates a complete run and a cooldown STOP before the first window', t => {
  const f = fixture(t);
  f.writeJSON(f.chain, 'session.json', { ...f.session, outcome: 'stop', reason: 'cool-down failed', jobs: [] });
  assert.equal(finalizeRepeat(f.out, f.chain, 'probe'), false);
  assert.match(f.report().reason, /cool-down failed/);
  f.initialize(4);
  f.writeJSON(f.chain, 'session.json', { ...f.session, outcome: 'stop', reason: 'workload cleanup failed' });
  assert.equal(finalizeRepeat(f.out, f.chain, 'probe'), false);
  assert.equal(f.report().validity, 'INVALID');
  assert.equal(f.report().reading, undefined);
});

test('finalizing a launcher STOP preserves the original window failure in both reports', t => {
  const f = fixture(t);
  f.initialize(4);
  f.writeJSON(f.chain, 'session.json', { ...f.session, outcome: 'stop', reason: 'job failed' });
  const active = p2Order[0].id;
  f.writeJSON(f.out, 'status.json', { ...f.status, active, outcome: 'failed', failure: 'client startup failed' });
  assert.equal(finalizeRepeat(f.out, f.chain, 'probe'), false);
  assert.equal(f.report().reason, `Launcher stop: job failed\n${active}: client startup failed`);
  assert.ok(readFileSync(join(f.out, 'comparison.md'), 'utf8').includes(`${active}: client startup failed`));
});

test('a placement failure or mismatched session cannot publish a reading', t => {
  const f = fixture(t);
  f.initialize(4);
  f.writeJSON(f.out, 'status.json', { ...f.status, validity: 'INVALID', failure: 'INVALID placement' });
  assert.equal(finalizeRepeat(f.out, f.chain, 'probe'), false);
  assert.match(f.report().reason, /INVALID placement/);
  f.initialize(4);
  f.writeJSON(f.chain, 'session.json', { ...f.session, id: 'other-session' });
  assert.equal(finalizeRepeat(f.out, f.chain, 'probe'), false);
  assert.match(f.report().reason, /does not match/);
});
