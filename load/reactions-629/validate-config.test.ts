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

test('requires the preregistered positive quiet wait bound', () => {
  const { replay } = config;
  const stabilization = { ...replay.stabilization };
  Reflect.deleteProperty(stabilization, 'maxQuietWaitMs');
  for (const changed of [stabilization, { ...stabilization, maxQuietWaitMs: 0 }, { ...stabilization, maxQuietWaitMs: -1 }]) {
    assert.match(validateConfig({ ...config, replay: { ...replay, stabilization: changed } }).join('\n'), /stabilization/);
  }
});

test('rejects a drift in blocks, cell a, reactor points, budgets or D6 settings', () => {
  const { replay, reclaim } = config;
  for (const [candidate, error] of [
    [{ ...config, replay: { ...replay, timedRequestsPerBlock: 999 } }, /four alternating blocks/],
    [{ ...config, replay: { ...replay, blockOrder: replay.blockOrder.slice(1) } }, /four alternating blocks/],
    [{ ...config, replay: { ...replay, stabilization: { ...replay.stabilization, quietSamples: 1 } } }, /stabilization/],
    [{ ...config, replay: { ...replay, websocketSchedule: { ...replay.websocketSchedule, pagesPerAccount: 300 } } }, /WebSocket schedule/],
    [{ ...config, replay: { ...replay, protocolBatchSize: 1_600 } }, /preregistration/],
    [{ ...config, replay: { ...replay, cells: { ...replay.cells, a: { ...replay.cells.a, expandMembers: true } } } }, /unchanged #515/],
    [{ ...config, replay: { ...replay, cells: { ...replay.cells, d: { ...replay.cells.d, reactors: [201, 2000, 20000] } } } }, /reactor counts/],
    [{ ...config, replay: { ...replay, budgets: { ...replay.budgets, a: { ...replay.budgets.a, p50PercentOfB: 106 } } } }, /P-R6 budgets/],
    [{ ...config, reclaim: { ...reclaim, organizations: reclaim.organizations.slice(1) } }, /D6 workload/],
    [{ ...config, reclaim: { ...reclaim, sweep: { ...reclaim.sweep, minimumComplete: 2 } } }, /B7 sweep/],
  ] as const) assert.match(validateConfig(candidate).join('\n'), error);
});

test('requires the instrumented B pin and its original base', () => {
  const { replay } = config;
  for (const changed of [
    { ...replay, arms: { ...replay.arms, B: replay.base } },
    { ...replay, base: replay.arms.B },
  ]) assert.match(validateConfig({ ...config, replay: changed }).join('\n'), /pinned instrumented baseline/);
});

test('rejects drift in either replay fixture seed', () => {
  const { replay } = config;
  for (const field of ['expansion', 'reactionOverlay'] as const) {
    const fixture = { ...replay.fixture, [field]: { ...replay.fixture[field], seed: 'PREREG-629-v2' } };
    assert.match(validateConfig({ ...config, replay: { ...replay, fixture } }).join('\n'), /D4 Member expansion/, field);
  }
});

test('rejects drift in each expanded cursor depth schedule', () => {
  const { replay } = config;
  const { cursorSchedule } = replay;
  const { expanded } = cursorSchedule;
  for (const [surface, depths] of [
    ['rest-50', [51]],
    ['rest-200', [200, 200]],
    ['websocket', [50, 50]],
    ['shared-refill', [50, 50]],
  ] as const) {
    const schedule = { ...cursorSchedule, expanded: { ...expanded, depths: { ...expanded.depths, [surface]: depths } } };
    assert.match(validateConfig({ ...config, replay: { ...replay, cursorSchedule: schedule } }).join('\n'), /Cursor schedule/, surface);
  }
});

for (const field of ['readers', 'discardedWarmupsPerReaderPerBlock', 'sharedRefillSubscribers'] as const) {
  test(`rejects drift in ${field}`, () => {
    const replay = { ...config.replay, [field]: 1 };
    assert.match(validateConfig({ ...config, replay }).join('\n'), /reader, warm-up or subscriber counts/);
  });
}

test('rejects drift in the reclaim seed or expiry window', () => {
  const { reclaim } = config;
  for (const [field, value] of [
    ['value', 'PREREG-629-v2'], ['expiryDays', 8], ['startOffsetSeconds', 1], ['endOffsetSecondsExclusive', 601],
  ] as const) {
    const seed = { ...reclaim.seed, [field]: value };
    assert.match(validateConfig({ ...config, reclaim: { ...reclaim, seed } }).join('\n'), /D6 workload/, field);
  }
});

test('rejects reclaim Organization mix and rate drift even when aggregate rates match', () => {
  const { reclaim } = config;
  const [first, second, ...remaining] = reclaim.organizations;
  for (const [label, organizations] of [
    ['fewer idle Organizations', reclaim.organizations.slice(0, -1)],
    ['fewer active Organizations', [{ ...first, receiptsPerSecond: 250, sendsPerSecond: 1_000 }, ...remaining]],
    ['unequal receipt rates', [{ ...first, receiptsPerSecond: 124 }, { ...second, receiptsPerSecond: 126 }, ...remaining]],
    ['unequal send rates', [{ ...first, sendsPerSecond: 499 }, { ...second, sendsPerSecond: 501 }, ...remaining]],
  ] as const) {
    assert.match(validateConfig({ ...config, reclaim: { ...reclaim, organizations } }).join('\n'), /D6 workload/, label);
  }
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
