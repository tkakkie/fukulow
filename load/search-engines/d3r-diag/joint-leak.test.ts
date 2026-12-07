import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { jointLeak } from './joint-leak.ts';
import type { Arm } from './joint-pages.ts';
import { jointPlan } from './joint-plan.ts';

test('formal #689 verdicts need a valid report mapped to the frozen candidate SQL', t => {
  const temp = mkdtempSync(join(tmpdir(), 'd3r-joint-leak-'));
  t.after(() => rmSync(temp, {recursive: true}));
  const sqlHashes = jointPlan().sqlHashes as Record<Arm, string>;
  const map = join(temp, 'map.json');
  const report = 'verdict.json';
  const short = {V2: {sqlHash: sqlHashes.V2, report}};
  const long = {Full: {sqlHash: sqlHashes.Full, report}};
  writeFileSync(map, JSON.stringify({short, long}));
  writeFileSync(join(temp, report), JSON.stringify({validity: 'INVALID', verdict: 'PASS'}));
  assert.deepEqual(jointLeak(map, sqlHashes).gates, {short: {V2: 'NOT DECIDABLE'}, long: {Full: 'NOT DECIDABLE'}});
  writeFileSync(join(temp, report), JSON.stringify({validity: 'VALID', verdict: 'PASS'}));
  assert.deepEqual(jointLeak(map, sqlHashes).gates, {short: {V2: 'PASS'}, long: {Full: 'PASS'}});
  short.V2.sqlHash = sqlHashes.V1;
  writeFileSync(map, JSON.stringify({short}));
  assert.throws(() => jointLeak(map, sqlHashes), /SQL hash differs/);
});
