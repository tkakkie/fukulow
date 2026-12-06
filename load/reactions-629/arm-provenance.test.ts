import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyReplayArm } from './arm-provenance.ts';
import { config } from './config.ts';

const candidate = 'a'.repeat(40);
const build = { commit: config.replay.arms.B, image: 'sha256:' + 'b'.repeat(64), binarySha256: 'c'.repeat(64) };
const running = { image: build.image, id: 'd'.repeat(64), startedAt: '2026-12-06T00:00:00Z', running: true };
const runtime = { inspect: () => running, executableHash: () => build.binarySha256 };

test('verifies pinned B and the recorded A against the built image and live executable', () => {
  assert.deepEqual(verifyReplayArm('B', candidate, build, running.id, runtime), {
    arm: 'B', commit: config.replay.arms.B, image: build.image, container: running.id, startedAt: running.startedAt,
    binarySha256: build.binarySha256,
  });
  assert.equal(verifyReplayArm('A', candidate, { ...build, commit: candidate }, running.id, runtime).commit, candidate);
  assert.throws(() => verifyReplayArm('B', candidate, { ...build, commit: candidate }, running.id, runtime), /expected/);
  assert.throws(() => verifyReplayArm('A', candidate, build, running.id, runtime), /expected/);
  assert.throws(() => verifyReplayArm('B', 'main', build, running.id, runtime), /full candidate SHA/);
});

test('refuses replaced images, modified executables and restarted containers', () => {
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
