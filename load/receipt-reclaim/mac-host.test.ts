import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { macRunLabel } from './mac-host.ts';

// run.ts reads load/ paths from the repository root at import; npm --prefix load test runs from load/.
process.chdir(resolve(import.meta.dirname, '../..'));
const { parseRunArgs, run } = await import('./run.ts');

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
  assert.throws(() => parse({ image: `sha256:${'A'.repeat(64)}` }), /image pinned/);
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

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill,
  });
  let running = true;
  function close(code: number | null, signal: string | null) {
    running = false;
    child.stdout.once('end', () => child.emit('close', code, signal));
    child.stdout.end();
    child.stderr.end();
  }
  function kill(signal = 'SIGTERM') {
    if (!running) return false;
    close(null, signal);
    return true;
  }
  return { child, close, get running() { return running; } };
}

const scenarios = [
  ['none', 'Mac recorded run with none foreign containers'],
  ['preflight', 'Mac recorded run with preflight foreign containers'],
  ['postflight', 'Mac recorded run with postflight foreign containers'],
  ['transient', 'Mac recorded run with transient foreign containers'],
  ['other-label', 'Mac recorded run rejects a start with a different run label'],
  ['early-exit', 'Mac recorded run rejects a watcher that exits early'],
  ['watcher-error', 'Mac recorded run rejects a watcher error'],
  ['postflight-error', 'Mac recorded run kills the watcher when postflight ps fails'],
] as const;

for (const [scenario, name] of scenarios) {
  test(name, async t => {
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
    const info = {
      cpus: 10, memoryBytes: 20_000_000_000, serverVersion: '29.0.0', operatingSystem: 'Docker Desktop', architecture: 'aarch64',
    };
    const watcher = fakeChild();
    const kill = t.mock.method(watcher.child, 'kill');
    const emit = (Action: string, ID: string, value?: string) => watcher.child.stdout.write(JSON.stringify({
      Type: 'container', Action, Actor: { ID, Attributes: value === undefined ? {} : { [macRunLabel]: value } },
    }) + '\n');
    const spawn = t.mock.method(childProcess, 'spawn', (program: string, args: string[]) => {
      assert.equal(program, 'docker');
      if (args[0] === 'events') {
        assert.equal(snapshots, 1);
        assert.deepEqual(args, ['events', '--since', time(0), '--filter', 'type=container', '--filter', 'event=start', '--format', '{{json .}}']);
        return watcher.child;
      }
      assert.equal(args[0], 'run');
      assert.ok(label);
      const labelIndex = args.indexOf(`${macRunLabel}=${label}`);
      assert.ok(labelIndex > 0);
      assert.equal(args[labelIndex - 1], '--label');
      return fakeChild().child;
    });
    syncBuiltinESMExports();
    t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
    const verdict = await run({ ...config, imageId: localId }, {
      recordHost: () => assert.fail('Mac full cells must use Mac host checks'),
      macDocker: ([command, ...args]) => {
        switch (command) {
          case 'info':
            for (const field of ['ServerVersion', 'OperatingSystem', 'Architecture']) assert.ok(args[1].includes(`{{json .${field}}}`));
            return JSON.stringify({ ...info, at: time(snapshots) });
          case 'ps':
            assert.match(args.at(-1)!, /io\.fukulow\.receipt-reclaim\.run/);
            snapshots++;
            if (snapshots === 1) return scenario === 'preflight' ? 'stale-container\tstale-run\n' : '';
            assert.equal(kill.mock.callCount(), 0);
            if (scenario === 'postflight-error') throw new Error('ps failed');
            if (scenario === 'other-label') emit('start', 'foreign-container', 'another-run');
            return `current-run-container\t${label}\n${scenario === 'postflight' ? 'foreign-container\n' : ''}`;
          default: return assert.fail(`Unexpected Docker command: ${command}`);
        }
      },
      measureCell: async (cell, path, image, _signal, sets, startSampling, createStack) => {
        assert.equal(sets, undefined);
        assert.ok(createStack);
        const session = createStack(path, image);
        const { services } = JSON.parse(readFileSync(join(path, 'compose.json'), 'utf8'));
        for (const name of ['app', 'db', 'migrate']) {
          const service = services[name];
          assert.equal(service.cpuset, undefined);
          const runLabel = service.labels.find((value: string) => value.startsWith(macRunLabel + '='));
          assert.ok(runLabel);
          label ??= runLabel.slice(macRunLabel.length + 1);
          assert.equal(runLabel, `${macRunLabel}=${label}`);
        }
        session.sql('test', true).stop();
        if (watcher.running) emit('start', `own-${cell.id}`, label);
        if (cell.id === 'R1') {
          for (let i = 0; i < 300; i++) emit('exec_start', 'health-check');
          if (scenario === 'transient') emit('start', 'foreign-container');
          if (scenario === 'early-exit') watcher.close(0, null);
          if (scenario === 'watcher-error') watcher.child.emit('error', new Error('watch failed'));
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
    assert.deepEqual(before.docker, info);
    assert.equal(before.loadAverage.length, 3);
    assert.equal(summary.host, 'mac');
    assert.equal(summary.hostDescription, description);
    assert.equal(readFileSync(join(out, 'summary.txt'), 'utf8').split('\n').filter(line => line.startsWith('Host: ')).join(''), description);
    assert.equal(status.runId, runId);
    assert.equal(verdict, scenario === 'none' ? 'PASS' : 'INVALID');
    assert.equal(summary.verdict, verdict);
    if (scenario === 'preflight') {
      assert.deepEqual(measured, []);
      assert.equal(spawn.mock.callCount(), 0);
      assert.deepEqual(before.runningForeignContainers, ['stale-container']);
      assert.deepEqual(before.violations, ['Foreign Docker containers: stale-container']);
      assert.match(summary.error, /preflight failed/);
      assert.equal(status.outcome, 'setup-failure');
      assert.equal(status.sampling, false);
      assert.equal(status.evidence, false);
      return;
    }
    assert.deepEqual(measured, ['R1', 'R2', 'N0']);
    assert.equal(spawn.mock.callCount(), 4);
    assert.deepEqual(kill.mock.calls.map(call => call.arguments), [['SIGKILL']]);
    assert.equal(watcher.running, false);
    assert.equal(status.outcome, scenario === 'none' ? 'success' : 'result-failure');
    assert.equal(status.evidence, scenario === 'none');
    if (scenario === 'postflight-error') {
      assert.match(summary.error, /Mac host postflight failed\. ps failed/);
      return;
    }
    const after = json('host-after');
    assert.deepEqual(after.docker, before.docker);
    assert.equal(after.loadAverage.length, 3);
    assert.deepEqual(after.runningForeignContainers, scenario === 'postflight' ? ['foreign-container'] : []);
    assert.deepEqual(after.startedForeignContainers, scenario === 'transient' || scenario === 'other-label' ? ['foreign-container'] : []);
    const expectedViolations = {
      none: [], postflight: ['Foreign Docker containers: foreign-container'],
      transient: ['Foreign Docker containers: foreign-container'],
      'other-label': ['Foreign Docker containers: foreign-container'],
      'early-exit': ['Docker event watcher exited before stop (0)'],
      'watcher-error': ['Docker event watcher failed: watch failed'],
    };
    assert.deepEqual(after.violations, expectedViolations[scenario]);
    assert.equal(json('provenance').host, 'mac');
    assert.equal(json('provenance').hostDescription, description);
  });
}
