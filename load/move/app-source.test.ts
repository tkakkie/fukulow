import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyAppSource } from './app-source.ts';
import { f2PairArm, f2PairBaseline } from './diagnostic-mode.ts';
import { parseRunArgs, selectRun } from './run-selection.ts';

const branch = 'codex/519-f2-arm-c9eb42a7';
const armTrackingRef = 'refs/remotes/origin/' + branch;
const select = (...args: string[]) => selectRun(parseRunArgs(['--commit', f2PairArm, ...args]).values).selection;
const git = (file: string, args: string[]) => {
  assert.equal(file, 'git');
  assert.deepEqual(args.slice(0, 2), ['-C', '/repo']);
  assert.ok([
    'rev-parse --verify ' + f2PairArm + '^{commit}',
    'show-ref --verify --hash refs/remotes/origin/main',
    'check-ref-format ' + armTrackingRef,
    'show-ref --verify --hash ' + armTrackingRef,
    'merge-base --is-ancestor ' + f2PairArm + ' ' + f2PairBaseline,
    'merge-base --is-ancestor ' + f2PairArm + ' ' + f2PairArm,
  ].includes(args.slice(2).join(' ')), args.join(' '));
  if (args[2] === 'merge-base' && args.at(-1) === f2PairBaseline)
    throw Object.assign(new Error('not an ancestor'), { status: 1 });
  return args.at(-1) === 'refs/remotes/origin/main' ? f2PairBaseline : f2PairArm;
};

test('formal selection rejects --arm-ref and source guard rejects a non-main app', () => {
  assert.throws(() => select('--arm-ref', branch), /requires --diagnostic/);
  assert.throws(() => verifyAppSource('/repo', f2PairArm, select(), false, git), /not reachable from refs\/remotes\/origin\/main/);
});

test('diagnostic selection without --arm-ref rejects a non-main app, even in smoke', () => {
  for (const smoke of [false, true])
    assert.throws(() => verifyAppSource('/repo', f2PairArm, select('--diagnostic'), smoke, git),
      /not reachable from refs\/remotes\/origin\/main/);
});

test('diagnostic provenance records the exact fetched remote-tracking ref, tip and app commit', () => {
  const selection = select('--diagnostic', '--arm-ref', branch);
  assert.deepEqual(verifyAppSource('/repo', f2PairArm, selection, false, git),
    { ref: armTrackingRef, tip: f2PairArm, commit: f2PairArm });
  assert.throws(() => verifyAppSource('/repo', f2PairArm, selection, true, (file, args) => {
    if (args[2] === 'show-ref') return f2PairBaseline;
    return git(file, args);
  }), /not reachable from refs\/remotes\/origin\/codex\/519-f2-arm/);
  assert.throws(() => verifyAppSource('/repo', f2PairArm, selection, true, (file, args) => {
    if (args[2] === 'show-ref') throw new Error('missing arm tracking ref');
    return git(file, args);
  }), /missing arm tracking ref/);
  assert.throws(() => selectRun(parseRunArgs(['--diagnostic', '--arm-ref', branch]).values), /requires an explicit --commit/);
});
