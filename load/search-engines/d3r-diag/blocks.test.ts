import assert from 'node:assert/strict';
import test from 'node:test';
import { statementResult } from './blocks.ts';

test('statement timing reads the psql value and preserves query output', () => {
  assert.deepEqual(statementResult('row\nTime: 12.375 ms\n00000', 'production', false),
    {outcome: 'completed', ms: 12.375, body: 'row'});
  assert.throws(() => statementResult('row\n00000', 'production', false), /timing/);
});
test('production cancellation and the Block T guard remain distinct', () => {
  assert.equal(statementResult('57014', 'production', false).outcome, 'search_timeout');
  assert.equal(statementResult('57014', 'guard', true).outcome, '> 60 s');
  assert.throws(() => statementResult('57014', 'guard', false), /SQLSTATE/);
  assert.throws(() => statementResult('42P01', 'production', false), /SQLSTATE/);
});
