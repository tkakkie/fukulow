import { writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { linuxSampler } from './pool-before-after-diagnostic-linux.ts';
import { missingPlacement, PlacementError, placementProblems, type PlacementPlan } from './pool-before-after-diagnostic-placement.ts';

export async function requireFixedHost(platform: string, readRelease = () => readFile('/etc/os-release','utf8')) {
  if (platform !== 'linux') throw new Error('--fixed-limits requires the prepared Ubuntu Linux host');
  const release = await readRelease();
  if (!/^ID=(?:ubuntu|"ubuntu")$/m.test(release)) throw new Error('--fixed-limits requires Ubuntu');
  return 'ubuntu';
}

export function fixedPlacement(dir: string, expected: PlacementPlan, docker: (...args:string[])=>Promise<string>) {
  const linux = linuxSampler(docker,()=>{ /* Missing required readbacks are checked below. */ });
  const save = (file:string, evidence:unknown) => writeFileSync(join(dir,file),JSON.stringify(evidence,null,2));
  const verify = (problems:string[]) => {
    if (problems.length) throw new PlacementError(problems.join('; '));
  };
  return {
    async verifyStart(app:string,db:string,generator:string,check:()=>void) {
      const deadline = performance.now()+15_000;
      while (performance.now()<deadline) {
        check();
        if (Number(await docker('inspect','--format','{{.State.Pid}}',generator).catch(()=>0))>0) {
          const names = {app,db,generator};
          await Promise.all([linux.captureHostStart(),...Object.entries(names).map(([role,name])=>linux.discover(role,name))]);
          const start = linux.startPlacement();
          const containers = Object.fromEntries(Object.keys(names).map(role=>[role,start.containers[role] ?? missingPlacement('No start snapshot')]));
          const problems = placementProblems(expected,start.host,containers);
          save('placement-start.json',{expected,...start,problems});
          verify(problems);
          return;
        }
        await delay(100);
      }
      throw new PlacementError('Generator did not reach the placement gate');
    },
    async verifyEnd(app:string,db:string,generator:string) {
      const end = await linux.finishPlacement({app,db,generator});
      const problems = placementProblems(expected,end.host.end,Object.fromEntries(Object.entries(end.containers).map(([role,row])=>[role,row.end])));
      for (const [role,{start,end:finish}] of Object.entries(end.containers)) {
        if (!('container' in start) || !('pid' in start.container) ||
            !('container' in finish) || !('pid' in finish.container) ||
            start.container.pid!==finish.container.pid || start.container.id!==finish.container.id) {
          problems.push(`${role}: container identity could not be verified at both boundaries`);
        }
      }
      save('placement.json',{expected,...end,endProblems:problems});
      verify(problems);
    },
  };
}
