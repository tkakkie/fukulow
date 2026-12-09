import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReplayArm, verifyReplayArm } from './arm-provenance.ts';
import { config } from './config.ts';
import { binarySha256, candidate, mockArmRuntime } from './fixtures/arm-runtime.ts';

const running = { image: 'sha256:' + 'b'.repeat(64), id: 'd'.repeat(64), startedAt: '2026-12-06T00:00:00Z', running: true };
const runtime = { inspect: () => running, executableHash: () => binarySha256 };

test('verifies pinned B and the recorded A against the built image and live executable', t => {
  mockArmRuntime(t);
  const b = buildReplayArm('B', candidate);
  const a = buildReplayArm('A', candidate);
  assert.deepEqual(verifyReplayArm('B', candidate, b, running.id, runtime), {
    arm: 'B', commit: config.replay.arms.B, base: config.replay.base,
    image: running.image, container: running.id, startedAt: running.startedAt, binarySha256,
  });
  assert.equal(verifyReplayArm('A', candidate, a, running.id, runtime).commit, candidate);
  assert.throws(() => verifyReplayArm('B', candidate, a, running.id, runtime), /expected/);
  assert.throws(() => verifyReplayArm('A', candidate, b, running.id, runtime), /expected/);
  assert.throws(() => verifyReplayArm('B', candidate, { ...b }, running.id, runtime), /Invalid build provenance/);
  assert.throws(() => verifyReplayArm('B', 'main', b, running.id, runtime), /full candidate SHA/);
});

test('refuses replaced images, modified executables and restarted containers', t => {
  mockArmRuntime(t);
  const build = buildReplayArm('B', candidate);
  assert.throws(() => verifyReplayArm('B', candidate, build, 'same-tag', {
    ...runtime, inspect: () => ({ ...running, image: 'sha256:' + 'e'.repeat(64) }),
  }), /Running image/);
  assert.throws(() => verifyReplayArm('B', candidate, build, running.id, {
    ...runtime, executableHash: () => 'e'.repeat(64),
  }), /Running executable/);
  let calls = 0;
  assert.throws(() => verifyReplayArm('B', candidate, build, running.id, {
    ...runtime, inspect: () => calls++ === 0 ? running : { ...running, startedAt: 'later' },
  }), /Running executable/);
});
