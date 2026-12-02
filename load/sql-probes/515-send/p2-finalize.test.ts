import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { thresholds } from '../../slice5/config.ts';
import { finalizeRepeat } from './p2-finalize.ts';
import { p2Label, p2Order } from './p2-repeat.ts';
import { waitSummary } from './p2-waits.ts';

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

test('both reports publish per-window sampler cadence and CPU as report-only, including after STOP', t => {
  const f = fixture(t);
  f.initialize(3);
  const [first, second] = p2Order;
  const firstDir = join(f.out, first.id);
  const summary = waitSummary([{ at: 0, backends: [] }, { at: 25, backends: [] }], 1);
  const expectedInterval = {
    periodMs: 10, samples: 2, spanMs: 25, samplesPerSecond: 40, meanGapMs: 25,
    p50GapMs: 25, p95GapMs: 25, p99GapMs: 25, maxGapMs: 25, skippedTicks: 1,
  };
  f.writeJSON(firstDir, 'wait-events.json', { summary, cpu: { status: 'available', psqlCpuMs: 1, backendCpuMs: 4 } });
  f.writeJSON(firstDir, 'instrument-after.json', { runDelay: { postgres: { surviving: [{ runtimeNs: 30e6 }, { runtimeNs: 20e6 }] } } });
  const unavailable = { status: 'unavailable', reason: 'After sampling: proc read failed' };
  f.writeJSON(join(f.out, second.id), 'wait-events.json', { summary, cpu: unavailable });
  for (const stopped of [false, true]) {
    if (stopped) f.writeJSON(f.chain, 'session.json', { ...f.session, outcome: 'stop' });
    assert.equal(finalizeRepeat(f.out, f.chain, 'probe'), !stopped);
    const report = f.report();
    assert.equal(report.evidence, false);
    assert.equal(report.instrumentOverhead.reportOnly, true);
    assert.equal(report.instrumentOverhead.windows.length, stopped ? 2 : p2Order.length);
    assert.deepEqual(report.instrumentOverhead.windows.slice(0, 2), [
      { id: first.id, interval: expectedInterval, cpu: { status: 'available', psqlCpuMs: 1, backendCpuMs: 4, oneCpuShare: 0.2, postgresRelativeLoad: 0.1 } },
      { id: second.id, interval: expectedInterval, cpu: unavailable },
    ]);
    const md = readFileSync(join(f.out, 'comparison.md'), 'utf8');
    assert.ok(md.includes('Wait sampler instrument overhead (report-only)'));
    assert.ok(md.includes('| Share of one CPU | Relative load vs surviving PostgreSQL runtime |'));
    assert.ok(md.includes('not a share of total PostgreSQL CPU'));
    assert.ok(md.includes(`| ${first.id} | 4.000 | 1.000 | 20.00% | 10.00% |`));
    assert.ok(md.includes(`- ${second.id} CPU unavailable. After sampling: proc read failed`));
  }
});
