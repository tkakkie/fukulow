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

test('requires reset fields, target statements, purger statements and qualified target relations', () => {
  const { replay } = config;
  const { observer } = replay;
  for (const patch of [
    { entryResetFields: ['stats_since', 'calls'] },
    { globalResetFields: observer.globalResetFields.slice(1) },
    { statements: { ...observer.statements, websocket: { ...observer.statements.websocket, target: [] } } },
    { purgerStatements: { ...observer.purgerStatements, A: [] } },
    { purgerStatements: { ...observer.purgerStatements, B: [] } },
    { targetRelations: { ...observer.targetRelations, 'rest-50': [] } },
    { targetRelations: { ...observer.targetRelations, 'rest-200': ['messages'] } },
  ]) {
    assert.match(validateConfig({ ...config, replay: { ...replay, observer: { ...observer, ...patch } } }).join('\n'), /B3–B5/);
  }
});

test('requires positive integer calls per page in both target and support SQL', () => {
  const { replay } = config;
  const { observer } = replay;
  const { websocket } = observer.statements;
  for (const group of ['target', 'support'] as const) {
    for (const callsPerPage of [0, -1, 1.5]) {
      const statements = {
        ...observer.statements,
        websocket: { ...websocket, [group]: [{ ...websocket[group][0], callsPerPage }, ...websocket[group].slice(1)] },
      };
      assert.match(validateConfig({ ...config, replay: { ...replay, observer: { ...observer, statements } } }).join('\n'), /B3–B5/);
    }
  }
});

test('requires the preregistered reclaim sample and comparison rules', () => {
  const { reclaim } = config;
  for (const patch of [{ sample: 'rows only' }, { compare: 'compare only to the baseline' }]) {
    const sweep = { ...reclaim.sweep, ...patch };
    assert.match(validateConfig({ ...config, reclaim: { ...reclaim, sweep } }).join('\n'), /B7 sweep/);
  }
});
