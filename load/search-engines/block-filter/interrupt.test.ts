import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { docker } from '../bench.ts';
import type { Window } from './workload.ts';

test('SIGINT after cold sampling reports interruption and removes the restored fixture', { timeout: 180_000 }, async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'fukulow-block-filter-interrupt-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const out = join(scratch, 'smoke');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./run.ts', import.meta.url)), '--smoke', '--out', out],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  t.signal.addEventListener('abort', () => child.kill('SIGINT'), { once: true });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    if (line === 'history-10') child.kill('SIGINT');
  });

  assert.deepEqual(await closed, [130, null], stderr);
  assert.match(stderr, /^Error: Interrupted by SIGINT/m);
  const status = JSON.parse(readFileSync(join(out, 'status.json'), 'utf8'));
  assert.equal(status.outcome, 'interrupted');
  assert.ok(status.complete.includes('history-1'));
  const fixture = JSON.parse(readFileSync(join(out, 'database.json'), 'utf8'));
  assert.equal(fixture.database, 'fixture');
  assert.equal(fixture.settings.track_io_timing, 'on');
  const windows: Window[] = readFileSync(join(out, 'timing.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line));
  const coldBatches = windows.filter(window => window.cache === 'cold').flatMap(window => window.batches);
  assert.ok(coldBatches.some(batch => batch.cold?.restarted && batch.samples.some(sample =>
    sample.status === 'ok' && sample.buffers.read > 0 && Number.isFinite(sample.explain.Plan['Shared I/O Read Time']))));
  assert.equal(docker('container', 'ls', '-aq', '--filter', `name=${fixture.container}`), '');
  assert.equal(docker('volume', 'ls', '-q', '--filter', `name=${fixture.container}-data`), '');
});
