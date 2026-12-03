import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { git } from './backport.ts';
import { searchInterval, type IntervalVisit } from './bisect-interval.ts';
import { measureCommit } from './bisect-probe.ts';
import { lingeringProbe } from './bisect-process.ts';
import type { BisectRole } from './bisect-search.ts';

const workers = 2;
const rounds = 2;
const runner = 'running 1 test\n';
const missingRunner = 'expected the probe runner to start exactly one test';
const invalidSetupReason = 'probe reported invalid setup';

function throughputLog(rate: number): string {
  return runner + JSON.stringify({
    record: 'reconnect_probe', phase: 'throughput', invalid: false, completed: true,
    workers, rounds, successes: 4, subscription_errors: 0, handshake_errors: 0,
    abnormal_disconnects: 0, intended_refusals: { total: 0 }, successes_per_s: rate,
  }) + '\n';
}

const good = { log: throughputLog(100) };
const invalidSetup = { log: runner + JSON.stringify({
  record: 'reconnect_probe', phase: 'throughput', invalid: true, status: 'INVALID setup',
}) + '\n' };
const lingering = { log: good.log, failure: lingeringProbe };
const noStart = { log: good.log, started: false };
const noBanner = { log: good.log.slice(runner.length) };

type Sample = { log: string; started?: boolean; failure?: string | Error };

function commitFixture(root: string) {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Probe Test', '-c', 'user.email=probe@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'Synthetic probe fixture');
  return git(root, 'rev-parse', 'HEAD');
}

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'reconnect-probe-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, 'repo');
  const worktree = join(directory, 'checkout');
  const out = join(directory, 'out');
  const sampleStarts = join(out, 'sample-starts');
  const probeSource = join(directory, 'probe-source');
  git(directory, 'init', '--template=', root);
  const hooks = join(directory, 'hooks');
  mkdirSync(hooks);
  git(root, 'config', 'core.hooksPath', hooks);
  mkdirSync(join(root, 'server/src/realtime/tests'), { recursive: true });
  writeFileSync(join(root, 'server/src/realtime/tests/existing.rs'), '');
  writeFileSync(join(root, 'server/src/realtime/tests.rs'), '');
  writeFileSync(join(root, 'server/Cargo.toml'), '[dev-dependencies]\nfukulow-test = "*"\n');
  mkdirSync(join(probeSource, 'reconnect_probe'), { recursive: true });
  writeFileSync(join(probeSource, 'reconnect_probe.rs'), '');
  mkdirSync(out);
  const commit = commitFixture(root);

  function measure(samples: readonly Sample[], { revision = commit, role = 'search', visit, stopped = true }: {
    revision?: string; role?: BisectRole; visit?: number; stopped?: boolean;
  } = {}) {
    let next = 0;
    const processes: Parameters<typeof measureCommit>[4]['processes'] = {
      stopped,
      async run(_command, { fd }) {
        const sample = samples[next++];
        assert.ok(sample, 'unexpected probe run');
        writeSync(fd, sample.log);
        if (sample.started !== false) appendFileSync(sampleStarts, 'start\n');
        if (sample.failure instanceof Error) throw sample.failure;
        return sample.failure ?? null;
      },
    };
    return measureCommit(root, worktree, revision, role, { out, env: {}, signal: new AbortController().signal,
      workers, rounds, processes }, visit === undefined ? undefined : { visit, sampleStarts, probeSource });
  }

  return { root, worktree, out, commit, measure };
}

for (const { label, sample, reason } of [
  { label: 'INVALID setup summary', sample: invalidSetup, reason: invalidSetupReason },
  { label: 'lingering probe', sample: lingering, reason: lingeringProbe },
  { label: 'unchanged sampleStarts', sample: noStart, reason: missingRunner },
  { label: 'missing runner banner', sample: noBanner, reason: missingRunner },
]) {
  test(`interval measurement reports a harness error for ${label}`, async t => {
    const { worktree, out, commit, measure } = fixture(t);
    const measured = await measure([good, sample], { visit: 7 });
    const log = `visit-7-search-${commit}-2.log`;
    assert.deepEqual(measured, { samples: [100], harness_error: { index: 2, log, reason } });
    assert.equal(readFileSync(join(out, log), 'utf8'), sample.log);
    assert.equal(existsSync(worktree), false);
  });
}

test('interval measurement keeps the checkout when the processes have not stopped', async t => {
  const { worktree, commit, measure } = fixture(t);
  const reason = 'probe stop unconfirmed: probe processes remain after SIGKILL';
  const measured = await measure([good, { log: good.log, failure: new Error(reason) }], { visit: 7, stopped: false });
  assert.deepEqual(measured, {
    samples: [100], harness_error: { index: 2, log: `visit-7-search-${commit}-2.log`, reason },
  });
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), commit);
});

test('non-interval measurement treats lingering probes as invalid samples', async t => {
  const { commit, measure } = fixture(t);
  assert.deepEqual(await measure([good, lingering]), {
    samples: [100],
    invalid_sample: { index: 2, log: `search-${commit}-2.log`, reason: lingeringProbe, outcome_classes: [] },
  });
});

test('non-interval measurement treats INVALID setup summaries as invalid samples', async t => {
  const { commit, measure } = fixture(t);
  assert.deepEqual(await measure([good, invalidSetup]), {
    samples: [100],
    invalid_sample: { index: 2, log: `search-${commit}-2.log`,
      reason: 'incomplete or failed throughput sample', outcome_classes: [] },
  });
});

test('non-interval measurement accepts throughput without the interval start evidence', async t => {
  const { measure } = fixture(t);
  assert.deepEqual(await measure([good, noStart, noBanner]), { samples: [100, 100, 100] });
});

test('non-interval measurement propagates thrown setup errors', async t => {
  const { root, worktree, measure } = fixture(t);
  const parentModule = 'server/src/realtime/tests.rs';
  rmSync(join(root, parentModule));
  const revision = commitFixture(root);
  await assert.rejects(measure([], { revision }), { code: 'ENOENT', path: join(worktree, parentModule) });
  assert.equal(existsSync(worktree), false);
});

test('interval search stops when a measured commit reports a lingering probe', async t => {
  const { root, commit: start, measure } = fixture(t);
  const middle = commitFixture(root);
  const end = commitFixture(root);
  const slower = { log: throughputLog(80) };
  const rows: IntervalVisit[] = [];
  const result = await searchInterval([start, middle, end], (revision, role, visit) => {
    const samples = revision === start ? [good, good, good]
      : revision === end ? [slower, slower, slower] : [slower, lingering];
    return measure(samples, { revision, role, visit });
  }, row => rows.push(row));

  assert.equal(result.outcome, 'harness_error');
  assert.deepEqual(result.stop, { visit: 3, commit: middle, role: 'search', reason: lingeringProbe });
  assert.deepEqual(result.endpoint_medians, { start: 100, end: 80 });
  assert.deepEqual(result.steps, []);
  assert.deepEqual(rows.map(row => row.role), ['endpoint_good', 'endpoint_bad', 'search']);
  assert.deepEqual(rows.at(-1), {
    visit: 3, commit: middle, role: 'search', samples: [80],
    harness_error: { index: 2, log: `visit-3-search-${middle}-2.log`, reason: lingeringProbe },
    baseline_commit: start, baseline_median: 100, median_successes_per_s: null, valid: false, classification: null,
  });
});
