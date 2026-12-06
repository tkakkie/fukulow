import assert from 'node:assert/strict';
import test from 'node:test';
import { changedDuringCell, comparePlacement, containerPlacement, diagnosticContainerOptions, diagnosticPlacement, hostPlacement, missingPlacement,
  parseAllowedList, parseCpuMax, parseCpuset, placementProblems, verifyHostTopology } from './pool-before-after-diagnostic-placement.ts';

test('parses effective and empty configured cpusets, and CPU and memory affinity lists', () => {
  assert.deepEqual(parseCpuset('0-2,6,8-9\n'),[0,1,2,6,8,9]);
  assert.deepEqual(parseCpuset('\n'),[]);
  assert.throws(() => parseCpuset('4-2'),/range/);
  const status = 'Name:\tk6\nCpus_allowed:\t00ff\nCpus_allowed_list:\t1,3-5\nMems_allowed_list:\t0-1\n';
  assert.deepEqual(parseAllowedList(status,'Cpus_allowed_list'),[1,3,4,5]);
  assert.deepEqual(parseAllowedList(status,'Mems_allowed_list'),[0,1]);
  assert.throws(() => parseAllowedList('Name:\tk6\n','Cpus_allowed_list'),/not found/);
});

test('uses disjoint whole SMT cores with the #796 housekeeping set', () => {
  assert.deepEqual(diagnosticPlacement(),{mode:'isolated',parent:'fukulow796.slice',
    app:[1,2,3,4,9,10,11,12],db:[1,2,3,4,9,10,11,12],generator:[5,6,13,14],housekeeping:[0,7,8,15]});
  assert.deepEqual(diagnosticPlacement(undefined,true).generator,[0,7,8,15]);
  assert.equal(diagnosticPlacement(undefined,true).parent,null);
  assert.throws(() => diagnosticPlacement('server=1-6;client=9-14;housekeeping=0,7,8,15'),/whole SMT cores/);
  assert.throws(() => diagnosticPlacement('server=1-4,9-12;client=5,13;housekeeping=0,7,8,15'),/partition/);
  assert.throws(() => diagnosticPlacement('server=1-4,9-12;client=4-6,13-14;housekeeping=0,7,8,15'),/overlap/);
});

test('diagnostic container options pin both layouts and set the cgroup parent only for isolation', () => {
  const isolated = diagnosticPlacement();
  const legacy = diagnosticPlacement(undefined,true);
  for (const role of ['app','db','generator'] as const) {
    assert.deepEqual(diagnosticContainerOptions(undefined,role),{});
    assert.deepEqual(diagnosticContainerOptions(legacy,role),{cpuset:'0,7,8,15'});
    assert.deepEqual(diagnosticContainerOptions(isolated,role),{
      cpuset:role === 'generator' ? '5,6,13,14' : '1,2,3,4,9,10,11,12',cgroup_parent:'fukulow796.slice',
    });
  }
});

test('checks effective and process affinity independently at a cell boundary', async () => {
  const plan = diagnosticPlacement();
  const read = async (path: string) => {
    if (path === '/sys/devices/system/cpu/online') return '0-15';
    if (path === '/proc/self/status') return 'Cpus_allowed_list:\t0,7-8,15';
    if (path === '/proc/42/status') return 'Cpus_allowed_list:\t5-6,13-14\nMems_allowed_list:\t0';
    if (path.endsWith('/cpuset.cpus.effective')) return '5-6,13-14';
    throw new Error('optional read unavailable');
  };
  const host = await hostPlacement(read);
  const docker = {id:'abcd',pid:42,cpusetCpus:'5-6,13-14',nanoCpus:0,memoryBytes:128};
  const snapshot = await containerPlacement(docker,'/sys/fs/cgroup/fukulow796.slice/docker-abcd.scope',read);
  assert.deepEqual(placementProblems(plan,host,{generator:snapshot}),[]);
  const changed = {...snapshot,values:{...snapshot.values,Cpus_allowed_list:[0,7,8,15]}};
  assert.deepEqual(placementProblems(plan,host,{generator:changed}),['generator: unexpected Cpus_allowed_list']);
  const unreadable = {...snapshot,values:{...snapshot.values,'cpuset.cpus.effective':missingPlacement('permission denied')}};
  assert.deepEqual(placementProblems(plan,host,{generator:unreadable}),['generator: unexpected cpuset.cpus.effective']);
  assert.deepEqual(placementProblems(plan,host,{generator:{...snapshot,cgroup:'/sys/fs/cgroup/system.slice/docker-abcd.scope'}}),
    ['generator: not under fukulow796.slice']);
});

test('requires live sibling topology to match the offline layout', async () => {
  const topology = async (path: string) => {
    const core = Number(/\/cpu(\d+)\//.exec(path)?.[1])%8;
    return `${core},${core+8}`;
  };
  await verifyHostTopology(topology);
  await assert.rejects(verifyHostTopology(path => path.includes('/cpu10/') ? Promise.resolve('10') : topology(path)),/CPUs 10/);
});

test('parses unlimited and capped cpu.max quotas in microseconds', () => {
  assert.deepEqual(parseCpuMax('max 100000\n'),{quotaUs:'max',periodUs:100000});
  assert.deepEqual(parseCpuMax('200000 100000\n'),{quotaUs:200000,periodUs:100000});
  assert.throws(() => parseCpuMax('max 0'),/Invalid/);
  assert.throws(() => parseCpuMax('200000'),/Expected/);
});

test('reports an observed placement change without treating missing reads or timestamps as changes', () => {
  const cpuMax = parseCpuMax('max 100000');
  const first = {at:1,values:{allowed:[1,2],cpuMax}};
  const second = {at:2,values:{allowed:[1,2],cpuMax:parseCpuMax('max 100000')}};
  assert.equal(comparePlacement(first,second).changedDuringCell,false);
  assert.equal(changedDuringCell(first.values,{...second.values,allowed:[1]}),true);
  assert.equal(changedDuringCell(first.values,{...second.values,cpuMax:parseCpuMax('200000 100000')}),true);
  assert.equal(changedDuringCell(first.values,{...second.values,allowed:missingPlacement('ENOENT')}),false);
});

test('retains readable placement next to each file failure and the Docker limits', async () => {
  const files: Record<string,string> = {
    '/cg/cpuset.cpus.effective':'0-2',
    '/cg/cpuset.mems.effective':'1',
    '/cg/cpu.max':'max 100000',
    '/cg/cpu.weight':'100',
    '/proc/42/status':'Cpus_allowed_list:\t0-2\nMems_allowed_list:\t1\n',
    '/proc/self/status':'Cpus_allowed_list:\t2\n',
    '/sys/devices/system/cpu/online':'0-7\n',
  };
  const read = async (path: string) => {
    if (files[path] === undefined) throw Object.assign(new Error('missing'),{code:'ENOENT'});
    return files[path];
  };
  const docker = {id:'abcd',pid:42,cpusetCpus:'0-2',nanoCpus:0,memoryBytes:128};
  const running = await containerPlacement(docker,'/cg',read);
  assert.deepEqual(running.values,{
    docker:{cpusetCpus:'0-2',nanoCpus:0,memoryBytes:128},
    'cpuset.cpus.effective':[0,1,2],'cpuset.mems.effective':[1],
    'cpuset.cpus':missingPlacement('/cg/cpuset.cpus: ENOENT'),
    'cpu.max':{quotaUs:'max',periodUs:100000},'cpu.weight':100,Cpus_allowed_list:[0,1,2],Mems_allowed_list:[1],
  });
  const stopped = await containerPlacement({...docker,pid:0},missingPlacement('Container has no running init PID'),read);
  assert.equal(comparePlacement(running,stopped).changedDuringCell,false);
  assert.deepEqual(stopped.values.Cpus_allowed_list,missingPlacement('Container has no running init PID'));
  assert.deepEqual((await hostPlacement(read)).values,{harnessAllowedCpus:[2],onlineCpus:[0,1,2,3,4,5,6,7]});
});
