import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { withOutput } from './output.ts';

test('W1 output publishes staged files after the writer succeeds', async t => {
  const out = mkdtempSync(join(tmpdir(), 'fukulow-w1-publish-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));

  await withOutput(out, async staging => {
    writeFileSync(join(staging, 'case.json'), '{}');
    writeFileSync(join(staging, 'fixture.dump'), 'dump');
    assert.deepEqual(readdirSync(out), [basename(staging)]);
  });

  assert.deepEqual(readdirSync(out).sort(), ['case.json', 'fixture.dump']);
  assert.equal(readFileSync(join(out, 'case.json'), 'utf8'), '{}');
  assert.equal(readFileSync(join(out, 'fixture.dump'), 'utf8'), 'dump');
});

test('W1 output removes partially published files and staging when publication fails', async t => {
  const out = mkdtempSync(join(tmpdir(), 'fukulow-w1-rollback-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));

  const failure = new Error('publication failed');
  const link = fs.linkSync;
  const mock = t.mock.method(fs, 'linkSync', (source: string, destination: string) => {
    if (readdirSync(out).length === 2) throw failure;
    link(source, destination);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  await assert.rejects(withOutput(out, async staging => {
    writeFileSync(join(staging, 'case.json'), '{}');
    writeFileSync(join(staging, 'fixture.dump'), 'dump');
  }), error => error === failure);
  assert.equal(mock.mock.callCount(), 2);
  assert.deepEqual(readdirSync(out), []);
});
