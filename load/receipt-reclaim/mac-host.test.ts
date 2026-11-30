import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { macRunLabel } from './mac-host.ts';
import { parseRunArgs, run } from './run.ts';

const localId = `sha256:${'a'.repeat(64)}`;
const runId = 'rehearsal-883-test';
const description = 'Host: Mac (Docker Desktop VM, no CPU pinning)';

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'receipt-reclaim-mac-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const marker = join(directory, 'HOST-BUSY');
  writeFileSync(marker, `run=${runId}\n`);
  return {
    out: join(directory, 'run'),
    env: { FUKULOW_HOST_BUSY: marker, FUKULOW_RUN_ID: runId },
    directory,
  };
}

test('Mac CLI accepts both content pins without a launcher and validates the host and marker', t => {
  const { out, env, directory } = setup(t);
  const parse = ({ platform = 'darwin' as NodeJS.Platform, image = localId, extra = [] as string[], environment = env } = {}) =>
    parseRunArgs(['--host', 'mac', '--recorded', '--image', image, '--out', out, ...extra], { platform, env: environment });
  for (const image of [localId, `registry:5000/fukulow@${localId}`]) {
    assert.deepEqual(parse({ image }), { mode: 'recorded', out, image, host: 'mac', runId });
  }
  assert.throws(() => parse({ platform: 'linux' }), /requires macOS/);
  assert.throws(() => parse({ extra: ['--cpu-sets', ''] }), /does not accept --cpu-sets/);
  assert.throws(() => parse({ image: 'fukulow:latest' }), /image pinned/);
  assert.throws(() => parse({ image: 'sha256:1234' }), /image pinned/);
  assert.throws(() => parse({ environment: { ...env, FUKULOW_HOST_BUSY: '' } }), /absolute FUKULOW_HOST_BUSY/);
  assert.throws(() => parse({ environment: { ...env, FUKULOW_HOST_BUSY: 'HOST-BUSY' } }), /absolute FUKULOW_HOST_BUSY/);
  assert.throws(() => parse({ environment: { ...env, FUKULOW_HOST_BUSY: join(directory, 'missing') } }), /existing, readable/);
  assert.throws(() => parse({ environment: { ...env, FUKULOW_HOST_BUSY: directory } }), /marker file/);
  assert.throws(() => parse({ environment: { ...env, FUKULOW_RUN_ID: '' } }), /non-empty FUKULOW_RUN_ID/);
  assert.throws(() => parse({ environment: { ...env, FUKULOW_RUN_ID: 'another-run' } }), /does not contain FUKULOW_RUN_ID/);
});

test('Ubuntu remains the default and Mac smoke bypasses full-cell host checks', t => {
  const { out } = setup(t);
  const args = ['--image', 'fukulow:smoke', '--out', out];
  const deps = { platform: 'darwin', env: {} } as const;
  assert.throws(() => parseRunArgs([...args, '--recorded'], deps), /Full cells require the #796 Linux CPU layout/);
  assert.throws(() => parseRunArgs([...args, '--host', 'ubuntu', '--recorded'], deps), /Full cells require the #796 Linux CPU layout/);
  assert.equal(parseRunArgs([...args, '--smoke'], deps)?.host, 'ubuntu');
  assert.equal(parseRunArgs([...args, '--smoke', '--host', 'mac'], { platform: 'linux', env: {} })?.host, 'mac');
});

for (const foreign of ['none', 'preflight', 'postflight', 'transient', 'history-limit'] as const) {
  test(`Mac recorded run with ${foreign} foreign containers`, async t => {
    const { out, env } = setup(t);
    t.mock.method(console, 'log', () => {});
    const config = parseRunArgs(['--host', 'mac', '--recorded', '--image', localId, '--out', out], {
      platform: 'darwin', env,
    });
    assert.ok(config);
    const measured: string[] = [];
    let label: string | undefined;
    let snapshots = 0;
    const time = (i: number) => `2026-11-30T01:00:0${i}.123456789Z`;
    const verdict = await run({ ...config, imageId: localId }, {
      recordHost: () => assert.fail('Mac full cells must use Mac host checks'),
      macDocker: ([command, ...args]) => {
        switch (command) {
          case 'info': return JSON.stringify({ cpus: 10, memoryBytes: 20_000_000_000, at: time(snapshots) });
          case 'ps':
            assert.match(args.at(-1)!, /io\.fukulow\.receipt-reclaim\.run/);
            snapshots++;
            if (snapshots === 1) return foreign === 'preflight' ? 'stale-container\tstale-run\n' : '';
            return `current-run-container\t${label}\n${foreign === 'postflight' ? 'foreign-container\n' : ''}`;
          case 'events':
            assert.deepEqual(args.slice(0, 4), ['--since', time(0), '--until', time(2)]);
            if (foreign === 'history-limit') return 'network\tconnect\tanother-network\n'.repeat(256);
            return `container\tstart\tcurrent-run-event\t${label}\n` +
              (foreign === 'transient' ? 'container\tstart\tforeign-container\n' : '');
          default: return assert.fail(`Unexpected Docker command: ${command}`);
        }
      },
      measureCell: async (cell, path, image, _signal, sets, startSampling, createStack) => {
        assert.equal(sets, undefined);
        assert.ok(createStack);
        createStack(path, image);
        const { services } = JSON.parse(readFileSync(join(path, 'compose.json'), 'utf8'));
        for (const name of ['app', 'db', 'migrate']) {
          const service = services[name];
          assert.equal(service.cpuset, undefined);
          const runLabel = service.labels.find((value: string) => value.startsWith(macRunLabel + '='));
          assert.ok(runLabel);
          label ??= runLabel.slice(macRunLabel.length + 1);
          assert.equal(runLabel, `${macRunLabel}=${label}`);
        }
        measured.push(cell.id);
        startSampling?.();
        return {
          cell, expectedChecksum: 'expected', actualChecksum: 'expected', startUs: 0, taggedAtUs: 0,
          expiringRows: 0, seedLeadMs: 0, seedAndChecksumMs: 0, seedLate: false, seedError: null,
          judgment: {
            verdict: cell.id === 'N0' ? 'FAIL' : 'PASS',
            invalid: [], failures: [], sweeps: [], incomplete: 0, initialRun: 0, lateSweeps: 0, lateExtraSeconds: 0,
            initialBacklog: null,
          },
        };
      },
    });
    const json = (name: string) => JSON.parse(readFileSync(join(out, name + '.json'), 'utf8'));
    const before = json('host-before');
    const summary = json('summary');
    const status = json('status');
    assert.deepEqual(before.docker, { cpus: 10, memoryBytes: 20_000_000_000 });
    assert.equal(before.loadAverage.length, 3);
    assert.equal(summary.host, 'mac');
    assert.equal(summary.hostDescription, description);
    assert.equal(readFileSync(join(out, 'summary.txt'), 'utf8').split('\n').filter(line => line.startsWith('Host: ')).join(''), description);
    assert.equal(status.runId, runId);
    assert.equal(verdict, foreign === 'none' ? 'PASS' : 'INVALID');
    assert.equal(summary.verdict, verdict);
    if (foreign === 'preflight') {
      assert.deepEqual(measured, []);
      assert.deepEqual(before.runningForeignContainers, ['stale-container']);
      assert.deepEqual(before.violations, ['Foreign Docker containers: stale-container']);
      assert.match(summary.error, /preflight failed/);
      assert.equal(status.outcome, 'setup-failure');
      assert.equal(status.sampling, false);
      assert.equal(status.evidence, false);
      return;
    }
    assert.deepEqual(measured, ['R1', 'R2', 'N0']);
    const after = json('host-after');
    assert.deepEqual(after.docker, before.docker);
    assert.equal(after.loadAverage.length, 3);
    assert.deepEqual(after.runningForeignContainers, foreign === 'postflight' ? ['foreign-container'] : []);
    assert.deepEqual(after.startedForeignContainers, foreign === 'transient' ? ['foreign-container'] : []);
    const expectedViolations = {
      none: [], postflight: ['Foreign Docker containers: foreign-container'],
      transient: ['Foreign Docker containers: foreign-container'],
      'history-limit': ['Docker event history reached its 256-event retention limit'],
    };
    assert.deepEqual(after.violations, expectedViolations[foreign]);
    assert.equal(json('provenance').host, 'mac');
    assert.equal(json('provenance').hostDescription, description);
    assert.equal(status.outcome, foreign === 'none' ? 'success' : 'result-failure');
    assert.equal(status.evidence, foreign === 'none');
  });
}
