import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { hostRecord } from '../harness-core/host-record.ts';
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
        taggedAtUs: 0, judgment: judge(cell, [], [], seedMatches),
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
