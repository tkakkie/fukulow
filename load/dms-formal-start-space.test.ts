import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readRunConfig, type Config } from './dms-formal-config.ts';
import { prepareImages } from './dms-formal-prepare.ts';
import { run, runCli } from './dms-formal-run.ts';
import { checkout, temporary, testImage } from './dms-formal-run-fixture.ts';
import { GiB, HeadroomError, requireStartHeadroom } from './dms-formal-storage.ts';

const requiredBytes = 300 * GiB;
const config: Config = {
  target: 'local', scenario: 'pool-overhead', mode: 'formal', attempts: 3,
  app: 'app', db: 'db', generator: 'generator', sha: testImage.revision, output: '',
  reviewedPatchSha256: createHash('sha256').update(readFileSync(join(checkout, 'load/pool-overhead-baseline.patch'))).digest('hex'),
};

function startSpaceArgs(t: TestContext) {
  const path = temporary(t), output = join(path, 'output'), file = join(path, 'config.env');
  writeFileSync(file, [
    'DM_FORMAL_TARGET=local',
    'DM_FORMAL_SCENARIO=pool-overhead',
    `DM_FORMAL_SHA=${config.sha}`,
    `DM_FORMAL_OUTPUT=${output}`,
    `DM_FORMAL_REVIEWED_PATCH_SHA256=${config.reviewedPatchSha256}`,
  ].join('\n'), { mode: 0o600 });
  return { args: [file, '--check-start-space'], output };
}

test('formal start requires the full budget, down to the byte', () => {
  assert.throws(() => requireStartHeadroom(config, {
    platform: 'darwin', freeBytes: () => requiredBytes - 1,
  }), { constructor: HeadroomError, requiredBytes, observedBytes: requiredBytes - 1 });
  assert.doesNotThrow(() => requireStartHeadroom(config, {
    platform: 'darwin', freeBytes: path => {
      assert.equal(path, '/tmp');
      return requiredBytes;
    },
  }));
});

test('formal start refuses an unreadable or invalid host free-space sample', () => {
  for (const freeBytes of [() => { throw new Error('statfs failed'); }, () => NaN, () => Infinity, () => -1]) {
    assert.throws(() => requireStartHeadroom(config, { platform: 'darwin', freeBytes }),
      { constructor: HeadroomError, requiredBytes, observedBytes: null });
  }
});

test('formal start refusal precedes image preparation, seed and output creation', async t => {
  const output = join(temporary(t), 'output');
  const startSpace = { platform: 'darwin', freeBytes: () => requiredBytes - 1 } as const;
  const unused = () => { throw new Error('Start refusal executed a command or installed a listener'); };
  await assert.rejects(prepareImages({ ...config, output, prepareImage: true }, checkout, unused, undefined, startSpace), HeadroomError);
  assert.equal(existsSync(output), false);
  await assert.rejects(run({ ...config, output }, { startSpace, exec: unused, transfer: unused, on: unused, off: unused }), HeadroomError);
  assert.equal(existsSync(output), false);
});

test('the start-space CLI reports insufficient and unreadable space without creating output', async t => {
  const { args, output } = startSpaceArgs(t);
  const stderr = t.mock.method(console, 'error', () => {});
  const platform = 'darwin';
  assert.equal(await runCli(args, { platform, freeBytes: () => requiredBytes }), 0);
  assert.equal(await runCli(args, { platform, freeBytes: () => requiredBytes - 1 }), 1);
  assert.equal(await runCli(args, { platform, freeBytes: () => { throw new Error('statfs failed'); } }), 1);
  assert.deepEqual(stderr.mock.calls.map(call => call.arguments), [
    [`Storage headroom insufficient at /tmp (required ${requiredBytes} bytes, observed ${requiredBytes - 1}).`],
    [`Storage headroom unreadable at /tmp (required ${requiredBytes} bytes, observed unavailable).`],
  ]);
  assert.equal(existsSync(output), false);
});

test('run refuses a start-space-only config before probing or creating output', async t => {
  const { args, output } = startSpaceArgs(t);
  const unused = () => assert.fail('Start-space-only config probed space, executed a command or installed a listener');
  await assert.rejects(run(readRunConfig(args, checkout), {
    startSpace: { platform: 'darwin', freeBytes: unused }, exec: unused, transfer: unused, on: unused, off: unused,
  }), { message: 'Use --check-start-space separately from a measurement' });
  assert.equal(existsSync(output), false);
});

test('pilot, smoke, seed diagnostics, SSH and Linux skip the formal Mac budget', () => {
  const freeBytes = () => assert.fail('An exempt invocation probed the formal Mac budget');
  for (const exempt of [
    { ...config, pilot: true }, { ...config, mode: 'smoke', scenario: 'smoke' },
    { ...config, seedDiagnostic: true }, { ...config, target: 'ssh' },
  ] satisfies Config[]) {
    requireStartHeadroom(exempt, { platform: 'darwin', freeBytes });
  }
  requireStartHeadroom(config, { platform: 'linux', freeBytes });
});
