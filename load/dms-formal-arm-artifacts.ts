import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { HostState } from './dms-formal-host.ts';
import { checked, execute } from './dms-formal-exec.ts';
import { sha256File } from './dms-formal-local.ts';
import { overheadOrder } from './dms-formal-overhead.ts';
import { reportOverheadArm } from './dms-formal-overhead-results.ts';
import { reportPilot } from './dms-formal-pilot.ts';
import { macRelative, ubuntuRelative } from './dms-formal-platform.ts';
import { rehearsalMark } from './dms-formal-rehearsal.ts';
import { rehearsalReceipt, writeRehearsalReceipt } from './dms-formal-rehearsal-artifacts.ts';
import { reportAttempt } from './dms-formal-results.ts';
import { directoryBytes, GiB, requireHeadroom, summaryLimit } from './dms-formal-storage.ts';

const command = (program: string, args: string[], timeout: number) => checked(execute, { program, args, timeout, captureStderr: true });
const save = (path: string, value: unknown) => writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value,null,2), { mode: 0o600 });

export async function reduceAttempt(root: string, s: HostState, attempt: number, expectedImage?: string) {
  const directory=`${root}/attempt-${attempt}`;
  requireHeadroom(root,directoryBytes(directory)+(s.mode==='smoke'||s.target==='local'?GiB:20*GiB));
  await command('gzip',['-df',directory+'/durable.jsonl.gz'],900000);
  if(s.formalRehearsal) {
    const arm = overheadOrder[attempt-1]!;
    await reportPilot(directory, ubuntuRelative, { arm, image: expectedImage!, machine: s.ubuntuMachine!, core: s.pilotSeconds! });
    writeRehearsalReceipt(directory);
  } else if(s.pilot)await reportPilot(directory,s.ubuntuMachine?ubuntuRelative:undefined);else if(s.overhead)await reportOverheadArm(directory,execute,s.label);else {
    const report=await reportAttempt(directory,s.mode,s.target==='local'?command=>execute({...command,env:{...process.env,DM_FORMAL_TARGET:'local',...(s.ubuntuMachine?{DM_FORMAL_LABEL:ubuntuRelative}:{})}}):execute,s.scenario);
    if(s.target==='local') {
      save(directory+'/judgment.json',{...report,label:s.ubuntuMachine?ubuntuRelative:macRelative,acceptance:false});
      save(directory+'/judgment.md',readFileSync(directory+'/judgment.md','utf8').replace(/^NON-ACCEPTANCE/,s.ubuntuMachine?ubuntuRelative:macRelative));
    }
  }
  rmSync(directory+'/ledger-buckets',{recursive:true,force:true});
  await command('tar',['-czf',`${root}/raw-${attempt}.tgz.tmp`,'-C',directory,...readdirSync(directory).filter(file=>file!=='extended' && !file.startsWith('organization-'))],1800000);
  renameSync(`${root}/raw-${attempt}.tgz.tmp`,`${root}/raw-${attempt}.tgz`);
  const archive=`${root}/raw-${attempt}.tgz`;
  const hash=await fileHash(s,archive);
  save(directory+'/manifest.json',{...(s.formalRehearsal?rehearsalMark:{}),reductionHost:s.generatorTarget,rawPath:archive,rawBytes:statSync(archive).size,sha256:hash.split(' ')[0],retention:s.ubuntuMachine?'Until operator deletes local raw evidence; raw download opt-in':'Until operator deletes VM; raw download opt-in'});
  await command('tar',['-czf',`${root}/summary-${attempt}.tgz`,'-C',directory,...['judgment.json','judgment.md','manifest.json','combined.json',...(s.formalRehearsal?[rehearsalReceipt]:[])].filter(file=>existsSync(directory+'/'+file))],120000);
  if(statSync(`${root}/summary-${attempt}.tgz`).size>summaryLimit)throw new Error('Summary exceeds 32 MiB transfer budget');
  rmSync(directory,{recursive:true,force:true});
}

export async function retainRaw(root: string, s: HostState, attempt: number) {
  const directory=`${root}/attempt-${attempt}`,archive=`${root}/raw-${attempt}.tgz`;
  if(existsSync(directory) && !existsSync(archive)) {
    requireHeadroom(root,directoryBytes(directory)+GiB);
    if(s.formalRehearsal)writeRehearsalReceipt(directory);
    await command('tar',['-czf',archive+'.tmp','-C',directory,...(s.formalRehearsal?readdirSync(directory):['.'])],1800000);
    renameSync(archive+'.tmp',archive);
    save(`${root}/raw-${attempt}-manifest.json`,{...(s.formalRehearsal?rehearsalMark:{}),rawPath:archive,rawBytes:statSync(archive).size,sha256:(await fileHash(s,archive)).split(' ')[0],incompleteAttempt:true});
    rmSync(directory,{recursive:true,force:true});
  }
}

async function fileHash(s:HostState,path:string) {
  if(s.target!=='local')return command('sha256sum',[path],600000);
  return sha256File(path);
}
