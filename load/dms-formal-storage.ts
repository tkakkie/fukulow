import { statfsSync, readdirSync, lstatSync } from 'node:fs';
import type { Config } from './dms-formal-config.ts';
export const GiB=1024**3;
export const summaryLimit=32*1024**2;
export const restoreHeadroomBytes=100*GiB;
// #426: a12 lost an estimated 196 GB by restore 1 (99.31 GB free vs ~295 GB after cleanup).
// a11r's later restore checks needed up to 1.73 GB more. Round up for evidence and Docker disk growth.
const localOverheadGrowthBytes=200*GiB;
export class HeadroomError extends Error {
  readonly requiredBytes:number;
  readonly observedBytes:number|null;
  constructor(path:string,requiredBytes:number,observedBytes:number|null) {
    super((observedBytes===null?'Storage headroom unreadable at ':'Storage headroom insufficient at ')+path);
    this.requiredBytes=requiredBytes;
    this.observedBytes=observedBytes;
  }
}
export function availableBytes(path:string) {
  const stat=statfsSync(path);
  return stat.bavail*stat.bsize;
}
export function requireHeadroom(path:string,bytes:number) {
  const observed=availableBytes(path);
  if(observed<bytes)throw new HeadroomError(path,bytes,observed);
}
export type StartSpaceProbe = { platform:NodeJS.Platform; freeBytes:typeof availableBytes };

export function requireStartHeadroom(config:Config, probe:StartSpaceProbe={platform:process.platform,freeBytes:availableBytes}) {
  if(probe.platform!=='darwin' || config.target!=='local' || config.scenario!=='pool-overhead' ||
    config.mode!=='formal' || config.pilot || config.seedDiagnostic)return;
  // The local restore uses scratch under /tmp, on the host volume backing Docker Desktop.
  const path='/tmp', required=localOverheadGrowthBytes+restoreHeadroomBytes;
  let observed:number;
  try {observed=probe.freeBytes(path);} catch {throw new HeadroomError(path,required,null);}
  if(!Number.isSafeInteger(observed) || observed<0)throw new HeadroomError(path,required,null);
  if(observed<required)throw new HeadroomError(path,required,observed);
}
export function directoryBytes(path:string):number {
  return readdirSync(path).reduce((total,name)=>{const child=path+'/'+name,stat=lstatSync(child);return total+(stat.isDirectory()?directoryBytes(child):stat.isFile()?stat.size:0);},0);
}
