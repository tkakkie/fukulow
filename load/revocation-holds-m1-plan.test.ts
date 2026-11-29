import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { m1Plan } from './revocation-holds-m1-plan.ts';
import { parseOptions } from './revocation-holds-plan.ts';

const out = ['--out', '/unused'];
test('M1 uses exactly the approved 24 slots and the four-slot rehearsal prefix', () => {
  const phase = (b: number) => [
    ['H2048-short', 1, 9], ['H2048-short', 1, b], ['Hcap-long', 1, b], ['Hcap-long', 1, 9],
    ['Hcap-long', 2, 9], ['Hcap-long', 2, b], ['H2048-short', 2, b], ['H2048-short', 2, 9],
    ['H2048-short', 3, 9], ['H2048-short', 3, b], ['Hcap-long', 3, b], ['Hcap-long', 3, 9],
  ].map(slot => [b, ...slot]);
  const signature = (rehearsal: boolean) => m1Plan(rehearsal).map(s => [s.step, `${s.cell}-${s.duration}`, s.repeat, s.arm]);
  assert.deepEqual(signature(false), [...phase(12), ...phase(15)]);
  assert.deepEqual(signature(true), phase(12).slice(0, 4));
});

test('--m1-steps is refused outside non-scored rehearsal staging', () => {
  for (const stage of [[], ['--preflight'], ['--preflight', '--rehearsal'], ['--overhead', '--rehearsal'],
    ['--overhead-summary', '/unused.json'], ['--overhead-summary', '/unused.json', '--rehearsal']]) {
    assert.throws(() => parseOptions([...out, ...stage, '--m1-steps', '12,15']), /requires non-scored --rehearsal/);
  }
});

test('M1 options fix observation and reject changes to the registered plan', () => {
  const args = [...out, '--rehearsal', '--m1-steps', '12,15'];
  assert.deepEqual(parseOptions(args).m1, { rehearsalBlock: false });
  assert.equal(parseOptions(args).e6ObserveMs, 60_000);
  assert.deepEqual(parseOptions([...args, '--repeats', '1', '--e6-observe-ms', '60000']).m1, { rehearsalBlock: true });
  for (const override of [['--e6-observe-ms', '0'], ['--cells', 'Hcap'], ['--controls', 'off'],
    ['--stall-messages', '10'], ['--repeats', '2'], ['--m1-steps', '12,15']]) {
    assert.throws(() => parseOptions([...args, ...override]), /--m1-steps/);
  }
  for (const value of [[], ['15,12'], ['12'], ['12,15,20']]) {
    assert.throws(() => parseOptions([...out, '--rehearsal', '--m1-steps', ...value]), /exactly 12,15/);
  }
});

test('the CLI rejects formal, preflight and overhead M1 before starting a stage', () => {
  const cli = resolve(import.meta.dirname, 'revocation-holds.ts');
  for (const stage of [[], ['--preflight', '--rehearsal'], ['--overhead', '--rehearsal'], ['--rehearsal', '--overhead-summary', '/unused.json']]) {
    const result = spawnSync(process.execPath, [cli, ...out, ...stage, '--m1-steps', '12,15'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires non-scored --rehearsal|Preflight and overhead use fixed Hcap plans/);
  }
});
