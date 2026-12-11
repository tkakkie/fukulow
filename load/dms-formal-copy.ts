import { checked, type Executor } from './dms-formal-exec.ts';
import { runUbuntuContainer } from './dms-formal-placement.ts';
import type { Placement } from './slice5/ubuntu-placement.ts';
// The daemon container outlives a failed CLI. Always stop, wait and remove the
// exact attempt-owned container before another restore can mutate the volume.
export async function removeCopy(exec:Executor,name:string) {
  const found=await checked(exec,{program:'docker',args:['ps','-aq','--filter',`name=^/${name}$`],timeout:10000});
  if(!found)return;
  try {
    await checked(exec,{program:'docker',args:['stop','--time','1',name],timeout:15000});
    await checked(exec,{program:'docker',args:['wait',name],timeout:15000});
  } finally {
    await checked(exec,{program:'docker',args:['rm','-fv',name],timeout:15000});
  }
}
export type CopyPlacement = { directory:string; save:(entry:Placement)=>void; read?:(path:string)=>string };
export async function copyVolume(exec:Executor,id:string,attempt:number,from:string,to:string,image:string,reset:boolean,pullNever=false,onFailure?:(error:unknown)=>void,ubuntu?:CopyPlacement) {
  const name=`${id}-copy-${attempt}`;
  const options=['--label',`dm-formal=${id}`,'-v',`${from}:/from:ro`,'-v',`${to}:/to`];
  const command=['sh','-ec',(reset?'find /to -mindepth 1 -maxdepth 1 -exec rm -rf {} +; ':'')+'cp -a /from/. /to/'];
  const attach=(args:string[])=>checked(exec,{program:'docker',args,timeout:7200000,captureStderr:!!onFailure});
  try {
    if (ubuntu) {
      // Bulk volume work runs on the server CPUs with PostgreSQL stopped.
      await runUbuntuContainer({...ubuntu,name,role:'server',options,image,command,attach,
        docker:args=>checked(exec,{program:'docker',args,timeout:15000,captureStderr:true})});
    } else await attach(['run',...(pullNever?['--pull=never']:[]),'--name',name,...options,image,...command]);
  } catch(error) {
    onFailure?.(error);
    throw error;
  } finally { await removeCopy(exec,name); }
}
