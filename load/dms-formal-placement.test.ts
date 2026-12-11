import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { measuredCpus, measurementSlice, sets796 } from './harness-core/frequency-layout.ts';
import { placementGateFile } from './slice5/placement-gate.ts';
import { composePlacement, PlacementError, placementInspectFormat, type Placement } from './slice5/ubuntu-placement.ts';
import { placementConditions, recordPlacement, runUbuntuContainer, servicePlacementConditions, ubuntuCpuLayout } from './dms-formal-placement.ts';
import { placementFixture, temporary } from './dms-formal-run-fixture.ts';

const id='1'.repeat(64), pid=123;
function readbacks(role:Placement['role']) {
  const row=placementFixture(role,id),cpus=row.expected.join(',');
  const files:Record<string,string> = {
    [`/proc/${pid}/cgroup`]:`0::${row.cgroup}\n`,
    [`/sys/fs/cgroup${row.cgroup}/cpuset.cpus.effective`]:cpus,
    [`/proc/${pid}/status`]:`Cpus_allowed_list:\t${cpus}\n`,
  };
  return {row,files,args:[pid,cpus,measurementSlice,id],read:(path:string)=>{
    if(!(path in files))throw new Error('unreadable');
    return files[path]!;
  }};
}

test('Ubuntu preflight reads the actual #796 coordinator, daemon and measurement masks',()=>{
  const files = {
    '/proc/self/status':'Cpus_allowed_list:\t0,7-8,15\n',
    '/sys/fs/cgroup/system.slice/docker.service/cpuset.cpus.effective':'0,7-8,15\n',
    [`/sys/fs/cgroup/${measurementSlice}/cpuset.cpus.effective`]:'1-6,9-14\n',
  };
  const read=(path:string)=>files[path as keyof typeof files]!;
  assert.deepEqual(ubuntuCpuLayout(read),{coordinator:sets796.housekeeping,daemon:sets796.housekeeping,measurement:measuredCpus});
  for(const [i,path] of Object.keys(files).entries()) {
    const label=['coordinator','Docker daemon','measurement slice'][i];
    assert.throws(()=>ubuntuCpuLayout(p=>p===path?'Cpus_allowed_list: 0-15\n':read(p)),new RegExp(label!));
    assert.throws(()=>ubuntuCpuLayout(p=>{if(p===path)throw new Error('EACCES');return read(p);}),new RegExp('Cannot read #796 '+label));
  }
});

test('Ubuntu requires the service and client cpusets from Docker, the host cgroup and the host process',async()=>{
  assert.deepEqual(composePlacement,{cgroup_parent:measurementSlice,cpuset:sets796.server.join(',')});
  for(const [name,role] of [['app','server'],['db','server'],['caddy','server'],['k6','client']] as const) {
    const fixture=readbacks(role), records:Placement[]=[];
    const read=await recordPlacement(async args=>{
      assert.deepEqual(args,['inspect','--format',placementInspectFormat,name]);
      return JSON.stringify(fixture.args);
    },name,role,row=>records.push(row),fixture.read);
    assert.deepEqual(records,[{...fixture.row,name,problem:undefined}]);
    assert.equal(read,records[0]);
  }
  for (const fault of ['parent','configured','effective','process','scope','read','inspect','stopped']) {
    const fixture=readbacks('server'), records:Placement[]=[];
    if(fault==='parent')fixture.args[2]='system.slice';
    if(fault==='configured')fixture.args[1]='0,7,8,15';
    if(fault==='effective')fixture.files[`/sys/fs/cgroup${fixture.row.cgroup}/cpuset.cpus.effective`]='0,7,8,15';
    if(fault==='process')fixture.files[`/proc/${pid}/status`]='Cpus_allowed_list: 2\n';
    if(fault==='scope')fixture.files[`/proc/${pid}/cgroup`]='0::/system.slice/docker.scope\n';
    if(fault==='read')delete fixture.files[`/proc/${pid}/status`];
    if(fault==='stopped')fixture.args[0]=0;
    await assert.rejects(recordPlacement(async()=>{
      if(fault==='inspect')throw new Error('Docker inspect unavailable');
      return JSON.stringify(fixture.args);
    },'app','server',row=>records.push(row),fixture.read),PlacementError,fault);
    assert.ok(records[0]?.problem,fault);
  }
});

test('Ubuntu only releases the container gate after host verification and removes a rejected container',async t=>{
  const root=temporary(t);
  for(const role of ['client','server'] as const)for(const valid of [true,false]) {
    const directory=join(root,`${role}-${valid}`), fixture=readbacks(role), events:string[]=[];
    if(!valid)fixture.files[`/proc/${pid}/status`]='Cpus_allowed_list: 0,7,8,15\n';
    let finish:(value:string)=>void=()=>assert.fail('missing attach resolver');
    const running=new Promise<string>(resolve=>{finish=resolve;});
    const gate=join(directory,placementGateFile);
    const run=runUbuntuContainer({
      directory,name:'owned',role,options:['--memory','1g'],image:'pinned-image',command:['work','arg'],
      docker:async args=>{
        events.push(args[0]!);
        if(args[0]==='create')assert.deepEqual(args.slice(0,10),
          ['create','--name','owned','--pull=never','--cgroup-parent',measurementSlice,'--cpuset-cpus',sets796[role].join(','),'--memory','1g']);
        if(args[0]==='inspect')return args.includes('{{.State.Running}}')?'true':JSON.stringify(fixture.args);
        if(args[0]==='rm') {
          assert.deepEqual(args,['rm','-fv','owned']);
          assert.equal(existsSync(gate),false);
          finish('removed');
        }
        return '';
      },
      attach:args=> {
        assert.deepEqual(args,['start','--attach','owned']);
        events.push('attach');
        return running;
      },
      save:row=>{
        events.push('readback');assert.equal(existsSync(gate),false);
        assert.equal(!row.problem,valid);
        if(valid)setImmediate(()=>{
          assert.equal(existsSync(gate),true);
          finish('verified');
        });
      },
      read:fixture.read,
    });
    if(valid)assert.equal(await run,'verified');
    else await assert.rejects(run,PlacementError);
    assert.deepEqual(events,['create','attach','inspect','inspect','readback',...(valid?[]:['rm'])]);
    assert.equal(existsSync(directory),false);
  }
});

test('Ubuntu removes the container when attach exits before placement verification', async t => {
  const directory = join(temporary(t), 'gate'), commands: string[][] = [];
  await assert.rejects(runUbuntuContainer({
    directory, name:'owned', role:'server', options:[], image:'pinned-image', command:['work'],
    docker:async args => {
      commands.push(args);
      return args[0]==='inspect' ? 'false' : '';
    },
    attach:async () => '',
    save:() => assert.fail('placement was never reached'),
  }), PlacementError);
  assert.deepEqual(commands.at(-1), ['rm', '-fv', 'owned']);
  assert.equal(existsSync(directory), false);
});

test('Ubuntu removes the container after an attach timeout and preserves the error if removal fails', async t => {
  const directory = join(temporary(t), 'gate'), fixture = readbacks('server');
  const attachError = new Error('Docker attach timed out');
  let removeAttempted = false;
  let rejectAttach: (error: Error) => void = () => assert.fail('missing attach rejection handler');
  const attach = new Promise<string>((_, reject) => { rejectAttach = reject; });
  await assert.rejects(runUbuntuContainer({
    directory, name:'owned', role:'server', options:[], image:'pinned-image', command:['work'],
    docker:async args => {
      if(args[0]==='inspect')return args.includes('{{.State.Running}}') ? 'true' : JSON.stringify(fixture.args);
      if(args[0]==='rm') {
        assert.deepEqual(args, ['rm', '-fv', 'owned']);
        removeAttempted = true;
        throw new Error('Docker removal failed');
      }
      return '';
    },
    attach:() => attach,
    save:() => rejectAttach(attachError),
    read:fixture.read,
  }), error => error === attachError);
  assert.equal(removeAttempted, true);
  assert.equal(existsSync(directory), false);
});

test('Ubuntu compares stable masks across different scopes and rejects unbound Caddy evidence',()=>{
  const other='2'.repeat(64);
  assert.deepEqual(placementConditions(placementFixture('client',id),'client',id),
    placementConditions(placementFixture('client',other),'client',other));
  const service={identity:{id},proxy:{id:other},placement:{service:placementFixture('server',id),proxy:placementFixture('server',other)}};
  assert.ok(servicePlacementConditions(service,'app').caddy);
  assert.throws(()=>servicePlacementConditions({...service,placement:{...service.placement,proxy:placementFixture('server',id)}},'app'),PlacementError);
  assert.throws(()=>servicePlacementConditions({...service,placement:{service:service.placement.service}},'app'),PlacementError);
});
