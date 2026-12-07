import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanup, label, refuseLeftovers } from './ownership.ts';

test('cleanup removes only Docker IDs with the exact run label, containers before network', () => {
  const owner = 'a'.repeat(32), id = '1'.repeat(64), calls: string[][] = [];
  cleanup(owner, (...args) => {
    calls.push(args);
    if (args[1] === 'ls') { assert.equal(args.at(-1), `label=${label}=${owner}`); return id; }
    if (args[1] === 'inspect') return owner;
    return '';
  });
  assert.deepEqual(calls.filter(([, method]) => method === 'rm'),
    [['container', 'rm', '-f', '-v', id], ['network', 'rm', id]]);
  assert.throws(() => cleanup(owner, (...args) => args[1] === 'ls' ? id : args[1] === 'inspect' ? 'different' : assert.fail()));
});

test('both running and stopped Stage W resources block a fresh run', () => {
  assert.doesNotThrow(() => refuseLeftovers(() => ''));
  for (const kind of ['container', 'network']) assert.throws(() => refuseLeftovers((type, _action, ...args) => {
    if (type === 'container') assert.ok(args.includes('-a'));
    return type === kind ? 'leftover' : '';
  }), /leftovers/);
});
