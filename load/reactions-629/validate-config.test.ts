import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './config.ts';
import { validateConfig } from './validate-config.ts';

test('the shipped preregistration validates and is deeply frozen', () => {
  assert.deepEqual(validateConfig(), []);
  assert.throws(() => Object.assign(config.replay.cells.d.reactors, { 0: 201 }), TypeError);
  assert.throws(() => Object.assign(config.reclaim.organizations[0], { receiptsPerSecond: 100 }), TypeError);
  assert.throws(() => Object.assign(config.replay.observer.statements.websocket.target[0], { callsPerPage: 2 }), TypeError);
});

test('rejects a drift in blocks, cell a, reactor points, budgets or D6 settings', () => {
  const { replay, reclaim } = config;
  for (const [candidate, error] of [
    [{ ...config, replay: { ...replay, timedRequestsPerBlock: 999 } }, /four alternating blocks/],
    [{ ...config, replay: { ...replay, blockOrder: replay.blockOrder.slice(1) } }, /four alternating blocks/],
    [{ ...config, replay: { ...replay, cells: { ...replay.cells, a: { ...replay.cells.a, expandMembers: true } } } }, /unchanged #515/],
    [{ ...config, replay: { ...replay, cells: { ...replay.cells, d: { ...replay.cells.d, reactors: [201, 2000, 20000] } } } }, /reactor counts/],
    [{ ...config, replay: { ...replay, budgets: { ...replay.budgets, a: { ...replay.budgets.a, p50PercentOfB: 106 } } } }, /P-R6 budgets/],
    [{ ...config, reclaim: { ...reclaim, organizations: reclaim.organizations.slice(1) } }, /D6 workload/],
    [{ ...config, reclaim: { ...reclaim, sweep: { ...reclaim.sweep, minimumComplete: 2 } } }, /B7 sweep/],
  ] as const) assert.match(validateConfig(candidate).join('\n'), error);
});
