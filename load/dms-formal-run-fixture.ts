import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { revisionLabel, type ImagePin } from './dms-formal-images.ts';

export const checkout=resolve(import.meta.dirname,'..');
export const testImage={revision:'a'.repeat(40),imageId:'sha256:'+'1'.repeat(64)};
export const inspectImage = (pin:ImagePin=testImage) => [{Id:pin.imageId,Config:{Labels:{[revisionLabel]:pin.revision}}}];
export function temporary(t: {after:(fn:()=>void)=>void}) { const path=mkdtempSync(`${tmpdir()}/dm-formal-test-`);t.after(()=>rmSync(path,{recursive:true,force:true}));return path; }
