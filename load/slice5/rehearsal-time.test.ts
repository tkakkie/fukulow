import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nights } from './config.ts';
import { projectedSessionMinutes } from './rehearsal-time.ts';
import { finishNight } from './run.ts';

test('rehearsal projects U1 and U2 from both arms and the full registered schedule', () => {
  const ms = (min: number) => min * 60_000;
  assert.equal(projectedSessionMinutes(nights.u1.parts, { A: [ms(3), ms(5)] }), 181.2);
  assert.equal(projectedSessionMinutes(nights.u2.parts, {
    B: [ms(4), ms(6)], C: [ms(5), ms(7)], D: [ms(8), ms(12)],
  }), 388.4);
});

test('rehearsal projection is unavailable without both arm samples for each part', () => {
  assert.equal(projectedSessionMinutes(nights.u1.parts, { A: [60_000] }), null);
  assert.equal(projectedSessionMinutes(nights.u2.parts, { B: [60_000, 60_000], C: [90_000, 90_000] }), null);
});

test('a projection over the deadline is reported beside observed time without failing rehearsal', () => {
  const rehearsalTime = {
    wallMinutes: 25,
    projectedFullSessionMinutes: projectedSessionMinutes(nights.u1.parts, { A: [480_000, 480_000] }),
    hardTimeoutMinutes: nights.u1.hardTimeoutMinutes,
    withinTimeout: true,
  };
  assert.ok(rehearsalTime.projectedFullSessionMinutes! > rehearsalTime.hardTimeoutMinutes);
  let summary: unknown;
  const exit = finishNight({
    output: '/unused', parts: ['A'], plan: { rounds: [], cellsA: [], cellsB: [], cellsC: [] }, results: [],
    save: (_, value) => { summary = value; }, writePartDArtifact: (_, write) => write(),
  }, {
    scope: nights.u1.scope, night: 'u1', smoke: true, failed: false, interrupted: '', faults: [], cleanupErrors: [],
    armCommits: nights.u1.commits, pins: nights.u1.commits, rehearsalTime,
  });
  assert.equal(exit, 0);
  assert.deepEqual((summary as { rehearsalTime: unknown }).rehearsalTime, rehearsalTime);
});
