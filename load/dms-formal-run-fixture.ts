import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { revisionLabel, type ImagePin } from './dms-formal-images.ts';
import { measurementSlice, sets796 } from './harness-core/frequency-layout.ts';
import type { Placement } from './slice5/ubuntu-placement.ts';

export const checkout=resolve(import.meta.dirname,'..');
export const checkoutRevision=()=>execFileSync('git',['-C',checkout,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
export const testImage={revision:'a'.repeat(40),imageId:'sha256:'+'1'.repeat(64)};
export const inspectImage = (pin:ImagePin=testImage) => [{Id:pin.imageId,Config:{Labels:{[revisionLabel]:pin.revision}}}];
export function temporary(t: {after:(fn:()=>void)=>void}) { const path=mkdtempSync(`${tmpdir()}/dm-formal-test-`);t.after(()=>rmSync(path,{recursive:true,force:true}));return path; }
export const placementFixture = (role:Placement['role'],id='1'.repeat(64)) => ({
  name:role, role, expected:sets796[role], parent:measurementSlice, configured:sets796[role],
  effective:sets796[role], process:sets796[role], cgroup:`/${measurementSlice}/docker-${id}.scope`,
});
