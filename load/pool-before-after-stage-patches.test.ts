import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { extractStageArchive, poolRepositoryRoot, stagePatches, verifyStagePatch } from './pool-before-after-stage-patches.ts';
import { aOnlyStages, commonStages } from './pool-before-after-stage-telemetry.ts';

const arms = ['A','B'] as const;
const recorder = 'server/src/database/stage.rs';

for (const arm of arms) {
  test(`stage hook ${arm} verifies the commit and patch contents`, () => {
    const pin = stagePatches[arm];
    const patch = readFileSync(new URL(`../${pin.path}`,import.meta.url));
    verifyStagePatch(arm,pin.commit,patch);
    assert.throws(() => verifyStagePatch(arm,stagePatches[arm==='A'?'B':'A'].commit,patch),/requires commit/);
    assert.throws(() => verifyStagePatch(arm,pin.commit,Buffer.concat([patch,Buffer.from('\n')])),/SHA-256 mismatch/);
  });
}

test('stage patches apply cleanly to the pinned git archives using the same recorder and wire schema', t => {
  const unavailable = arms.filter(arm => {
    const result = spawnSync('git',['cat-file','-t',stagePatches[arm].commit],{cwd:poolRepositoryRoot,encoding:'utf8'});
    if (result.status===128 && /could not get object info/i.test(result.stderr)) return true;
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stdout.trim(),'commit');
    return false;
  });
  if (unavailable.length) return t.skip(`Pinned commits are absent locally: ${unavailable.map(arm=>stagePatches[arm].commit).join(', ')}. Load CI fetches full history.`);
  const dir = mkdtempSync(join(tmpdir(),'pool-stage-test-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const sources = arms.map(arm => {
    const source = join(dir,arm);
    mkdirSync(source);
    extractStageArchive(arm,stagePatches[arm].commit,join(dir,`${arm}.tar`),source);
    assert.ok(readFileSync(join(source,'server/src/lib.rs'),'utf8').includes(stagePatches[arm].commit));
    return readFileSync(join(source,recorder),'utf8');
  });
  assert.equal(sources[0],sources[1]);
  const wire = [...sources[0].matchAll(/^    \w+ => "(\w+)", (true|false);$/gm)];
  assert.deepEqual(wire.filter(row=>row[2]==='false').map(row=>row[1]).sort(),[...commonStages].sort());
  assert.deepEqual(wire.filter(row=>row[2]==='true').map(row=>row[1]).sort(),[...aOnlyStages].sort());
});
