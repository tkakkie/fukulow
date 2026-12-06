import assert from 'node:assert/strict';
import test from 'node:test';
import { changedDuringCell, comparePlacement, containerPlacement, hostPlacement, missingPlacement, parseAllowedList,
  parseCpuMax, parseCpuset } from './pool-before-after-diagnostic-placement.ts';

test('parses effective and empty configured cpusets, and CPU and memory affinity lists', () => {
  assert.deepEqual(parseCpuset('0-2,6,8-9\n'),[0,1,2,6,8,9]);
  assert.deepEqual(parseCpuset('\n'),[]);
  assert.throws(() => parseCpuset('4-2'),/range/);
  const status = 'Name:\tk6\nCpus_allowed:\t00ff\nCpus_allowed_list:\t1,3-5\nMems_allowed_list:\t0-1\n';
  assert.deepEqual(parseAllowedList(status,'Cpus_allowed_list'),[1,3,4,5]);
  assert.deepEqual(parseAllowedList(status,'Mems_allowed_list'),[0,1]);
  assert.throws(() => parseAllowedList('Name:\tk6\n','Cpus_allowed_list'),/not found/);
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
