import assert from 'node:assert/strict';
import test from 'node:test';
import { cMatrix } from './c-fixture.ts';
import { cProbeTransactions } from './c-limits.ts';
import { orderProbeChannels, timedProbeSender } from './multi-channel.ts';

test('ten-Channel probes give the extended timeout only to overlapping senders at points 25–27', () => {
  const sorted = Array.from({ length: 10 }, (_, index) => ({ id: String(index), fixtureIndex: 10 - index }));
  for (const [index, point] of cMatrix(false).entries()) {
    const targets = orderProbeChannels(point, sorted);
    const overlap = cProbeTransactions(point).sender;
    const longPoint = index >= 24 && index <= 26;
    for (const target of targets) {
      const query = timedProbeSender(target, 'SELECT 1;', overlap);
      const longSender = longPoint && target.fixtureIndex === 1;
      assert.match(query, longSender
        ? /statement_timeout='3300000ms'; SET LOCAL lock_timeout='3150000ms'/
        : /statement_timeout='850s'; SET LOCAL lock_timeout='840s'/,
      `point ${index + 1}, Channel ${target.fixtureIndex}`);
    }
  }
});
