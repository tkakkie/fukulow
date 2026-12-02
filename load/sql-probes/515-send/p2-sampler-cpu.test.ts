import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSamplerCpu, readSamplerCpu, samplerCpuCost, samplerCpuLoad } from './p2-sampler-cpu.ts';

const stat = (pid: string, comm: string, start: string) => `${pid} (${comm}) S ${'0 '.repeat(18)}${start} 0`;
const raw = [stat('10', 'psql', '123'), '1000000 2000 3', stat('20', 'postgres', '456'), '4000000 5000 6'].join('\n');

test('sampler CPU parser matches container PIDs and reads runtime, delay and slices', () => {
  assert.deepEqual(parseSamplerCpu(raw, '10', '20'), {
    psql: { start: '123', runtimeNs: 1_000_000, runDelayNs: 2_000, slices: 3 },
    backend: { start: '456', runtimeNs: 4_000_000, runDelayNs: 5_000, slices: 6 },
  });
  assert.throws(() => parseSamplerCpu(raw, '11', '20'), /Unexpected \/proc\/11\/stat/);
  assert.throws(() => parseSamplerCpu(raw.replace('4000000', '-1'), '10', '20'), /Malformed \/proc\/20\/schedstat/);
  assert.throws(() => parseSamplerCpu(raw.split('\n').slice(0, -1).join('\n'), '10', '20'), /Incomplete/);
  assert.deepEqual(readSamplerCpu('unused', '10'), { status: 'unavailable', reason: 'Missing or invalid sampler PostgreSQL backend PID' });
});

test('sampler CPU load uses counter deltas, reports relative PostgreSQL load and retains cost with zero or missing denominators', () => {
  const before = parseSamplerCpu(raw, '10', '20');
  const after = parseSamplerCpu(raw.replace('1000000', '3000000').replace('4000000', '12000000'), '10', '20');
  const cost = samplerCpuCost(before, after);
  assert.deepEqual(cost, { status: 'available', psqlCpuMs: 2, backendCpuMs: 8 });
  assert.deepEqual(samplerCpuLoad(cost, 100, 50_000_000), { ...cost, oneCpuShare: 0.1, postgresRelativeLoad: 0.2 });
  assert.deepEqual(samplerCpuLoad(cost, 0), { ...cost, oneCpuShare: null, postgresRelativeLoad: null });
  assert.deepEqual(samplerCpuLoad(cost, undefined, 0), { ...cost, oneCpuShare: null, postgresRelativeLoad: null });
  assert.deepEqual(samplerCpuLoad(cost, 100, 0), { ...cost, oneCpuShare: 0.1, postgresRelativeLoad: null });
  assert.deepEqual(samplerCpuLoad(samplerCpuCost(before, before), 100, 50_000_000),
    { status: 'available', psqlCpuMs: 0, backendCpuMs: 0, oneCpuShare: 0, postgresRelativeLoad: 0 });
  const unavailable = { status: 'unavailable', reason: 'proc read failed' } as const;
  assert.deepEqual(samplerCpuLoad(unavailable, 100, 50_000_000), unavailable);
  assert.equal(samplerCpuCost(after, before).status, 'unavailable');
  assert.equal(samplerCpuCost(before, { ...after, backend: { ...after.backend, start: '457' } }).status, 'unavailable');
});
