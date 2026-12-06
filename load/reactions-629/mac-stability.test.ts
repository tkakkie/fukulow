import assert from 'node:assert/strict';
import test from 'node:test';
import { dockerIsPinned, foreignProcesses, judgeQuietMac } from './mac-stability.ts';

const thermal = `Note: No thermal warning level has been recorded
Note: No performance warning level has been recorded
Note: No CPU power status has been recorded`;
const quiet = { loadPerCpu: 0.5, thermal, maxForeignProcessCpu: 20, totalForeignCpu: 80,
  dockerPinned: true, foreignContainers: [] };

test('fails closed on foreign CPU, load, temperature, missing metrics and foreign containers', () => {
  assert.equal(judgeQuietMac(quiet), true);
  for (const patch of [{ loadPerCpu: NaN }, { loadPerCpu: 0.51 }, { thermal: '' },
    { thermal: thermal.replace('Note: No CPU power status has been recorded', 'CPU_Speed_Limit = 70\nCPU_Scheduler_Limit = 100') },
    { maxForeignProcessCpu: 20.1 }, { totalForeignCpu: 80.1 }, { dockerPinned: false }, { foreignContainers: ['foreign'] }])
    assert.equal(judgeQuietMac({ ...quiet, ...patch }), false);
});

const nominalFields = [
  'Thermal_Level = 0',
  'Performance_Level = 0',
  'CPU_Speed_Limit = 100',
  'CPU_Scheduler_Limit = 100',
];

test('accepts explicit nominal pmset fields with extra CPU metadata', () => {
  const thermal = [...nominalFields, 'CPU_Available_CPUs = 8'].map(line => `\t${line}`).join('\r\n');
  assert.equal(judgeQuietMac({ ...quiet, thermal }), true);
});

test('rejects contradictory or malformed pmset fields even alongside nominal output', () => {
  for (const fields of [thermal, nominalFields.join('\n')]) {
    const rejectedFields = [
      'Thermal_Level = 1',
      'Performance_Level = 1',
      'CPU_Speed_Limit = 70',
      'CPU_Scheduler_Limit = 80',
      'Thermal_Level = 0.5',
      'CPU_Speed_Limit = 100%',
      'CPU_Scheduler_Limit =',
    ];
    assert.deepEqual(rejectedFields.filter(field => judgeQuietMac({ ...quiet, thermal: `${fields}\n${field}` })), []);
  }
});

test('checks Docker Desktop VM CPU and effective memory', () => {
  const vm = { NCPU: 10, MemTotal: 20_965_158_912, OperatingSystem: 'Docker Desktop' };
  assert.equal(dockerIsPinned(vm), true);
  assert.equal(dockerIsPinned({ ...vm, NCPU: 9 }), false);
  assert.equal(dockerIsPinned({ ...vm, MemTotal: 16 * 1024 ** 3 }), false);
  assert.equal(dockerIsPinned({ ...vm, MemTotal: 24 * 1024 ** 3 }), false);
  assert.equal(dockerIsPinned({ ...vm, OperatingSystem: 'Ubuntu' }), false);
});

test('recognizes the runner tree and Docker Desktop processes using paths', () => {
  const rows = ` 1 0 0.0 /sbin/launchd
  10 1 83.3 node
  11 10 30.0 /bin/zsh
  12 11 21.0 /bin/ps
  20 1 41.0 /Applications/Docker.app/Contents/MacOS/com.docker.backend
  21 1 10.0 /usr/local/bin/com.docker.backend
  22 1 99.0 /usr/local/bin/foreign program`;
  assert.deepEqual(foreignProcesses(rows, 10), [
    { pid: 22, cpu: 99, command: 'foreign program' }, { pid: 21, cpu: 10, command: 'com.docker.backend' },
    { pid: 1, cpu: 0, command: 'launchd' },
  ]);
  assert.throws(() => foreignProcesses('stat output unavailable', 10), /could not read/i);
});
