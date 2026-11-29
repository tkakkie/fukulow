import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { missingFromProvenance } from '../harness-core/provenance-coverage.ts';
import { sharedFiles } from './provenance.ts';
import { readdirSync } from 'node:fs';

test('receipt reclaim provenance covers the harness and both models', () => {
  const root = resolve(import.meta.dirname, '../..');
  const directory = 'load/receipt-reclaim';
  const list = readdirSync(resolve(root, directory)).map(file => `${directory}/${file}`);
  const entries = ['run.ts', 'phase-sim-delays.ts', 'phase-sim.ts'].map(file => `${directory}/${file}`);
  assert.deepEqual(missingFromProvenance(entries, [...sharedFiles, ...list], root), []);
});
