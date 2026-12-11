import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { sha256 } from '../harness-core/sealed-jsonl.ts';
import type { BlockEvidence, PageSetupFailure } from './evidence.ts';
import { appCommit, label, plan, seed, slots } from './plan.ts';
import { finalReport } from './report.ts';
import { artifactHashes } from './seal.ts';

function sealedRun(t: TestContext, failure?: { pageSetupFailure: PageSetupFailure; error: string }) {
  const root = mkdtempSync(join(tmpdir(), 'notify413-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, 'out'), chain = join(root, 'chain');
  mkdirSync(out);
  mkdirSync(chain);
  const mode = 'smoke', job = 'notify413-smoke', session = 'session';
  const json = (dir: string, file: string, data: unknown) => writeFileSync(join(dir, file), JSON.stringify(data));
  const launcher = (exit: number) => json(chain, 'session.json', {
    id: session, queue: job, hostBusy: 'released', workloadProblems: [], jobs: [{ name: job, out, exit }],
  });
  const clock = (ok: boolean) => json(chain, `${job}-clock-events.json`, { launchSession: session, ok, events: [] });
  const blocks = plan(mode).map((block): BlockEvidence => {
    const planned = slots(block).length;
    return { block, start: 1, planned, onSchedule: planned, sendMs: Array(planned).fill(1), creates: [],
      crashes: 0, gates: { cooldown: true, pinning: true, hostBusy: true }, problems: [],
      pages: Array.from({ length: block.pages }, (_, i) => ({
        id: String(i), channels: ['open', 'burst', 'other'], reads: [], widths: [], batches: [], notices: [],
      })),
      server: { cpuSeconds: 1, durationMs: block.durationMs, access: [], statements: [] } };
  });
  const rows = failure ? [blocks[0], { block: blocks[1].block, pageSetupFailure: failure.pageSetupFailure }] : blocks;
  const raw = rows.map(row => JSON.stringify(row) + '\n').join('');
  const provenance = JSON.stringify({ appCommit, seed, mode }) + '\n' +
    JSON.stringify({ problems: failure ? [failure.error] : [] }) + '\n';
  writeFileSync(join(out, 'raw.jsonl'), raw);
  writeFileSync(join(out, 'provenance.jsonl'), provenance);
  writeFileSync(join(out, 'chromium-affinity.jsonl'), '{}\n');
  json(out, 'seal.json', { mode, designation: label, session, rawSha256: sha256(raw),
    provenanceSha256: sha256(provenance), artifacts: artifactHashes(out) });
  launcher(failure ? 1 : 0);
  clock(true);
  return { out, launcher, clock, report: () => finalReport(mode, out, chain) };
}

test('final report keeps sealed page setup failures out of scored blocks', t => {
  const flags = { ready: true, subscribed: false, granted: true, hidden: true, baselines: false };
  const error = `steady/2 ON: Page 0 did not confirm the ON Member fixture (${JSON.stringify(flags)})`;
  const run = sealedRun(t, { pageSetupFailure: { pageIndex: 0, flags }, error });
  const result = run.report();
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.blocks, []);
  assert.deepEqual(result.errors, [error, 'Missing or extra blocks']);
});

for (const file of ['raw.jsonl', 'chromium-affinity.jsonl']) {
  test(`final report detects tampered ${file}`, t => {
    const run = sealedRun(t);
    assert.equal(run.report().status, 'PASS');
    appendFileSync(join(run.out, file), '\n');
    const result = run.report();
    assert.equal(result.status, 'INVALID');
    assert.deepEqual(result.cells, []);
    assert.ok(result.errors.includes('Missing or mismatched harness evidence'));
  });
}

test('final report rejects a launcher exit that differs from the sealed result', t => {
  const run = sealedRun(t);
  run.launcher(1);
  const result = run.report();
  assert.equal(result.status, 'INVALID');
  assert.ok(result.errors.includes('Launcher exit differs from the sealed result'));
});

test('final report rejects failed launcher clock evidence', t => {
  const run = sealedRun(t);
  run.clock(false);
  const result = run.report();
  assert.equal(result.status, 'INVALID');
  assert.ok(result.errors.includes('Launcher clock evidence failed'));
});
