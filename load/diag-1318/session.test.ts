import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { schedule, seconds } from './plan.ts';
import { sessionInput } from './session.ts';

test('a resumed session is hash-bound to the same inputs and its scheduled prefix', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-w-test-'));
  try {
    const binding = {revision: 'commit', image: 'image', fixture: 'fixture', stageS: 'stageS'};
    const windows = schedule().slice(0, 6).map(window => ({...window, accepted: window.rate * seconds[window.rate],
      acceptedInWindow: window.rate * seconds[window.rate],
      dropped: 0, p50: 1, p95: 1, p99: 1, rowsPerSend: 297, wal: 100, amortizedWal: 120, closingWal: 500, io: 50,
      cpu: 0.0001, duty: 0.2, tail: 18_000, indexScans: [0]}));
    const path = join(dir, 'windows.json');
    const raw = JSON.stringify({binding, windows});
    writeFileSync(path, raw);
    const hash = createHash('sha256').update(raw).digest('hex');
    assert.deepEqual(sessionInput(path, hash, binding), windows);
    assert.throws(() => sessionInput(path, hash, {...binding, fixture: 'changed'}), /inputs differ/);
    assert.throws(() => sessionInput(path, 'wrong hash', binding), /hash mismatch/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
