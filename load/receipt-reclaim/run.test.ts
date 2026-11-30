import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { hostRecord } from '../harness-core/host-record.ts';
import { smoke } from './cells.ts';
import { fixture } from './fixture.ts';
import { judge } from './judge.ts';

test('an R1 seed checksum mismatch stops before R2 and N0 and records a setup failure', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'receipt-reclaim-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cwd = process.cwd();
  process.chdir(resolve(import.meta.dirname, '../..'));
  t.after(() => process.chdir(cwd));
  const { run } = await import('./run.ts');
  t.mock.method(console, 'log', () => {});

  const out = join(directory, 'run');
  const measured: string[] = [];
  const verdict = await run({ mode: 'recorded', out, image: 'test', imageId: 'test' }, {
    recordHost: path => ({ ...hostRecord(path, () => null), platform: 'test' }),
    measureCell: async (cell, _out, _image, _signal, _sets, startSampling) => {
      measured.push(cell.id);
      const seedMatches = cell.id !== 'R1';
      if (seedMatches) startSampling?.();
      return {
        cell, expectedChecksum: 'expected', actualChecksum: seedMatches ? 'expected' : 'mismatch',
        startUs: 0, taggedAtUs: 0, expiringRows: 0, seedLeadMs: 0, seedAndChecksumMs: 0,
        seedLate: false, seedError: null, judgment: judge(cell, [], [], seedMatches),
      };
    },
  });

  assert.deepEqual(measured, ['R1']);
  assert.equal(verdict, 'INVALID');
  const { outcome, sampling, evidence } = JSON.parse(readFileSync(join(out, 'status.json'), 'utf8'));
  assert.deepEqual({ outcome, sampling, evidence }, { outcome: 'setup-failure', sampling: false, evidence: false });
  const { judgment } = JSON.parse(readFileSync(join(out, 'R1', 'result.json'), 'utf8'));
  assert.ok(judgment.invalid.includes('Seed checksum mismatch'));
});

for (const { name, late, matches, reason } of [
  {
    name: 'a matching checksum completed at the planned start is a pre-sampling setup failure',
    late: true, matches: true, reason: 'Seed and checksum did not finish before planned cell start',
  },
  {
    name: 'a checksum mismatch before the planned start reports only the setup failure',
    late: false, matches: false, reason: 'Seed checksum mismatch',
  },
]) test(name, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'receipt-reclaim-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cwd = process.cwd();
  process.chdir(resolve(import.meta.dirname, '../..'));
  t.after(() => process.chdir(cwd));
  const { run } = await import('./run.ts');
  const { measure } = await import('./measure.ts');
  t.mock.method(console, 'log', () => {});

  const startTime = Date.UTC(2026, 0, 10);
  t.mock.method(Date, 'now', () => startTime);
  let elapsedMs = 0;
  t.mock.method(performance, 'now', () => elapsedMs);
  // Smoke seeds 560 receipts. Its lead is 5 s plus 12 ms for those receipts.
  const leadMs = 5012;
  const expected = fixture(smoke, (startTime + leadMs) * 1000);
  const queries: string[] = [];
  const out = join(directory, 'run');
  const verdict = await run({ mode: 'smoke', out, image: 'test', imageId: 'test' }, {
    recordHost: path => ({ ...hostRecord(path, () => null), platform: 'test' }),
    measureCell: (cell, path, image, signal, sets, startSampling) =>
      measure(cell, path, image, signal, sets, startSampling, () => ({
        prepare: async () => ({ app: 'app', db: 'db' }),
        sql: () => ({
          query: async sql => {
            queries.push(sql);
            if (sql !== expected.checksumSql) return '';
            elapsedMs = late ? leadMs : leadMs - 1;
            return matches ? expected.expectedChecksum : 'mismatch';
          },
          stop: () => {},
        }),
        start: () => assert.fail('Setup failure started the server'),
        logs: () => assert.fail('Setup failure read logs'),
        appLogs: () => assert.fail('Setup failure began sampling'),
        down: async () => {},
      })),
  });
  assert.deepEqual(queries, ['SELECT 1;', expected.seedSql, expected.checksumSql]);
  assert.equal(verdict, 'INVALID');
  const { outcome, sampling, evidence } = JSON.parse(readFileSync(join(out, 'status.json'), 'utf8'));
  assert.deepEqual({ outcome, sampling, evidence }, { outcome: 'setup-failure', sampling: false, evidence: false });
  const result = JSON.parse(readFileSync(join(out, 'smoke', 'result.json'), 'utf8'));
  assert.equal(result.actualChecksum, matches ? result.expectedChecksum : 'mismatch');
  assert.equal(result.seedLate, late);
  assert.equal(result.judgment.verdict, 'INVALID');
  assert.deepEqual(result.judgment.invalid, [reason]);
  assert.deepEqual(result.judgment.failures, []);
  const summary = readFileSync(join(out, 'summary.txt'), 'utf8').trimEnd().split('\n');
  assert.deepEqual(summary.filter(line => line.startsWith('  ')), [`  ${reason}`]);
  assert.equal(summary.at(-1), `smoke setup failed: ${reason}`);
});
