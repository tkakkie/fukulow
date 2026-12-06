import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bCommit } from './pool-before-after-args.ts';
import { diagnosticACommit } from './pool-before-after-diagnostic-plan.ts';
import type { Arm } from './pool-before-after-summary.ts';

export const poolRepositoryRoot = fileURLToPath(new URL('../',import.meta.url));

export const stagePatches = {
  A:{commit:diagnosticACommit,path:'load/pool-stage-cac02bda.patch',sha256:'4758c02b99f3383f756047ee7d23974d87f255a9375ba5f1d4f344b09daaa675'},
  B:{commit:bCommit,path:'load/pool-stage-956f91e1.patch',sha256:'b8757527f2e3d1ec3533415abfb8058da83b25de6cd0c9f4fa18b7e02639f87c'},
} as const;

export function verifyStagePatch(arm: Arm, commit: string, patch: Buffer) {
  const pin = stagePatches[arm];
  if (commit !== pin.commit) throw new Error(`Stage hook ${arm} requires commit ${pin.commit}`);
  if (createHash('sha256').update(patch).digest('hex') !== pin.sha256) {
    throw new Error(`Stage hook ${arm} patch SHA-256 mismatch`);
  }
}

// Only call with an empty destination and a git archive extracted by this module.
export function extractStageArchive(arm: Arm, commit: string, archive: string, source: string) {
  const patch = readFileSync(new URL(`../${stagePatches[arm].path}`,import.meta.url));
  verifyStagePatch(arm,commit,patch);
  execFileSync('git',['archive','--format=tar',`--output=${resolve(archive)}`,commit],{cwd:poolRepositoryRoot});
  execFileSync('tar',['-xf',archive,'-C',source]);
  const options = {cwd:source,input:patch};
  execFileSync('git',['apply','--check','-'],options);
  execFileSync('git',['apply','-'],options);
}

export function checkStageArchives() {
  const scratch = mkdtempSync(resolve(tmpdir(),'pool-stage-check-'));
  try {
    for (const arm of ['A','B'] as const) {
      const source = resolve(scratch,arm);
      mkdirSync(source);
      extractStageArchive(arm,stagePatches[arm].commit,resolve(scratch,`${arm}.tar`),source);
    }
  } finally {
    rmSync(scratch,{recursive:true,force:true});
  }
}
