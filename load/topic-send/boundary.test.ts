import assert from 'node:assert/strict';
import test from 'node:test';
import { boundaryEvidence } from './boundary.ts';
import { boundaryToleranceMs } from './plan.ts';

const window = { start: 1_700_000_000_000, end: 1_700_000_060_000 };

function captures(offsetMs = 0) {
  const sample = (target: number) => ({ db: { at: target + offsetMs }, cpu: { at: target + offsetMs } });
  const edge = (target_ns: number) => ({ target_ns, read_ns: target_ns + offsetMs * 1e6 });
  return {
    samples: { start: sample(window.start), end: sample(window.end) },
    server: { start: edge(10_000_000_000), end: edge(70_000_000_000), drain: edge(85_000_000_000) },
  };
}

for (const ms of [0, boundaryToleranceMs]) {
  test(`capture offsets of ${ms} ms are valid at every boundary`, () => {
    const { samples, server } = captures(ms);
    assert.deepEqual(boundaryEvidence(window, samples, server), {
      offsetsMs: { db: { start: ms, end: ms }, cpu: { start: ms, end: ms }, server: { start: ms, end: ms, drain: ms } },
      reasons: [],
    });
  });
}

test('a DB sample exactly at the early tolerance is valid', () => {
  const { samples } = captures();
  samples.start.db.at -= boundaryToleranceMs;
  const { offsetsMs, reasons } = boundaryEvidence(window, samples);
  assert.equal(offsetsMs.db.start, -boundaryToleranceMs);
  assert.deepEqual(reasons, []);
});

for (const stage of ['start', 'end'] as const) {
  for (const [source, name] of [['db', 'DB'], ['cpu', 'CPU']] as const) {
    test(`${name} ${stage} is invalid 1 ms beyond the tolerance`, () => {
      const { samples, server } = captures();
      const ms = boundaryToleranceMs + 1;
      samples[stage][source].at += ms;
      const { offsetsMs, reasons } = boundaryEvidence(window, samples, server);
      const minimum = source === 'db' ? -boundaryToleranceMs : 0;
      assert.equal(offsetsMs[source][stage], ms);
      assert.deepEqual(reasons, [`${name} ${stage} boundary offset ${ms} ms is outside [${minimum}, ${boundaryToleranceMs}] ms`]);
    });
  }
}

for (const stage of ['start', 'end', 'drain'] as const) {
  test(`Server ${stage} is invalid 1 ms beyond the tolerance`, () => {
    const { samples, server } = captures();
    const ms = boundaryToleranceMs + 1;
    server[stage].read_ns += ms * 1e6;
    const { offsetsMs, reasons } = boundaryEvidence(window, samples, server);
    assert.equal(offsetsMs.server[stage], ms);
    assert.deepEqual(reasons, [`Server ${stage} boundary offset ${ms} ms is outside [0, ${boundaryToleranceMs}] ms`]);
  });
}

test('an early DB sample beyond tolerance and an early CPU sample invalidate a plain cell', () => {
  const { samples } = captures();
  const dbMs = -boundaryToleranceMs - 1;
  samples.start.db.at += dbMs;
  samples.end.cpu.at -= 1;
  const { offsetsMs, reasons } = boundaryEvidence(window, samples);
  assert.deepEqual(offsetsMs, { db: { start: dbMs, end: 0 }, cpu: { start: 0, end: -1 }, server: {} });
  assert.deepEqual(reasons, [
    `DB start boundary offset ${dbMs} ms is outside [${-boundaryToleranceMs}, ${boundaryToleranceMs}] ms`,
    `CPU end boundary offset -1 ms is outside [0, ${boundaryToleranceMs}] ms`,
  ]);
});

test('non-finite capture and target times yield invalid reasons and null offsets', () => {
  const { samples, server } = captures();
  samples.start.db.at = NaN;
  samples.end.cpu.at = Infinity;
  server.start.target_ns = -Infinity;
  server.end.read_ns = NaN;
  const { offsetsMs, reasons } = boundaryEvidence(window, samples, server);
  assert.deepEqual(offsetsMs, { db: { start: null, end: 0 }, cpu: { start: 0, end: null },
    server: { start: null, end: null, drain: 0 } });
  assert.deepEqual(reasons, ['DB start', 'CPU end', 'Server start', 'Server end'].map(name =>
    `${name} boundary offset is non-finite (NaN ms)`));
});

test('an early server read is invalid', () => {
  const { samples, server } = captures();
  server.start.read_ns -= 1e6;
  const { offsetsMs, reasons } = boundaryEvidence(window, samples, server);
  assert.equal(offsetsMs.server.start, -1);
  assert.deepEqual(reasons, [`Server start boundary offset -1 ms is outside [0, ${boundaryToleranceMs}] ms`]);
});
