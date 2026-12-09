import { execFileSync } from 'node:child_process';
import { statfsSync, statSync, readdirSync, lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Config } from './dms-formal-config.ts';
import { localPlatform, localRunParent } from './dms-formal-platform.ts';
import { dockerHostOverride, requireNativeDocker } from './dms-formal-ubuntu.ts';
import { localSocketPath } from './reactions-629/ubuntu-docker.ts';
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
export type StartSpaceProbe = {
  platform:NodeJS.Platform; freeBytes:typeof availableBytes;
  dockerRoot?: () => string; device?: (path: string) => number;
};

function dockerRoot() {
  const docker = (args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  localSocketPath(dockerHostOverride() ?? docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']));
  const info = JSON.parse(docker(['info', '--format', '{{json .}}']));
  requireNativeDocker(info);
  return info.DockerRootDir;
}

function requireStartBytes(path: string, required: number, freeBytes: typeof availableBytes) {
  let observed:number;
  try {observed=freeBytes(path);} catch {throw new HeadroomError(path,required,null);}
  if(!Number.isSafeInteger(observed) || observed<0)throw new HeadroomError(path,required,null);
  if(observed<required)throw new HeadroomError(path,required,observed);
}

export function requireStartHeadroom(config:Config, probe?:StartSpaceProbe) {
  if(config.target!=='local')return;
  const platform=localPlatform(probe?.platform);
  if(config.scenario!=='pool-overhead' || config.mode!=='formal' || config.pilot || config.seedDiagnostic)return;
  const path=localRunParent(platform,config.output), required=localOverheadGrowthBytes+restoreHeadroomBytes;
  const freeBytes=probe?.freeBytes ?? availableBytes;
  // Docker Desktop's disk image grows on the same host volume as /tmp.
  if(platform==='darwin')return requireStartBytes(path,required,freeBytes);
  let docker:string, shared:boolean;
  try {
    docker=(probe?.dockerRoot ?? dockerRoot)();
    if(typeof docker!=='string' || !isAbsolute(docker))throw new Error('Invalid Docker root');
  } catch {throw new HeadroomError('Docker root',required,null);}
  const device=probe?.device ?? (path=>statSync(path).dev);
  const readDevice=(path:string)=>{
    try {
      const dev=device(path);
      if(Number.isSafeInteger(dev) && dev>=0)return dev;
    } catch { /* Report the unreadable path below. */ }
    throw new HeadroomError(path,required,null);
  };
  shared=readDevice(path)===readDevice(docker);
  // Attempt 12 measured combined growth, with no reliable split between evidence and Docker.
  // Allow that growth on either filesystem. The restore reserve is additional on Docker's filesystem.
  requireStartBytes(path,shared?required:localOverheadGrowthBytes,freeBytes);
  if(docker!==path)requireStartBytes(docker,required,freeBytes);
}
export function directoryBytes(path:string):number {
  return readdirSync(path).reduce((total,name)=>{const child=path+'/'+name,stat=lstatSync(child);return total+(stat.isDirectory()?directoryBytes(child):stat.isFile()?stat.size:0);},0);
}
