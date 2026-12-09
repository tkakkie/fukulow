import assert from 'node:assert/strict';
import { test } from 'node:test';
import { args, readGo, validateGo } from './options.ts';
import { appCommit } from './plan.ts';

const go = { issue: 413, app: appCommit, mode: 'formal', quote: 'Approved formal run', date: '2026-12-10' };

test('args requires an explicit mode, absolute paths and a separate go file', () => {
  assert.deepEqual(args(['formal', '/kit', '/out', '/go']), { mode: 'formal', kit: '/kit', out: '/out', goFile: '/go' });
  for (const invalid of [
    ['formal', '/kit', '/out'], ['rehearsal', '/kit', '/kit', '/go'], ['smoke', 'kit', '/out', '/go'],
    ['formal', '/kit', '/out', '/go', '--rerun'], ['unknown', '/kit', '/out', '/go'],
  ]) assert.throws(() => args(invalid));
  assert.throws(() => readGo('/notify413-test-missing-go-file', 'formal'));
});

test('go must be explicit for the selected mode and the exact app pin', () => {
  assert.deepEqual(validateGo(go, 'formal'), { quote: go.quote, date: go.date });
  for (const variant of [null, {}, { ...go, issue: 287 }, { ...go, mode: 'rehearsal' },
    { ...go, app: 'main' }, { ...go, quote: ' ' }, { ...go, date: '2026-02-30' }]) {
    assert.throws(() => validateGo(variant, 'formal'));
  }
  assert.throws(() => validateGo(go, 'smoke'));
});
