import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { jsonName, label, log, markdownName, writeReport } from './report.ts';

test('both report files label a partial run and explain unavailable derivations', () => {
  const out = mkdtempSync(join(tmpdir(), 'diagnostic-wal-report-'));
  try {
    writeReport(out, {mode: 'smoke', rows: 1000, startedAt: 't', errors: ['phase stopped'], phases: []});
    assert.deepEqual(readdirSync(out).sort(), [jsonName, markdownName].sort());
    const json = JSON.parse(readFileSync(join(out, jsonName), 'utf8'));
    assert.equal(json.label, label);
    assert.equal(json.evidence, false);
    const md = readFileSync(join(out, markdownName), 'utf8');
    assert.ok(md.startsWith(`# ${label}\n`));
    assert.match(md, /First-touch FPI share.*NOT EVALUATED/);
    assert.match(md, /phase stopped/);
    assert.match(md, /backfill state before W1 Sends/);
  } finally {
    rmSync(out, {recursive: true});
  }
});

test('runtime log and error lines each carry the diagnostic label', t => {
  const stdout = t.mock.method(console, 'log', () => {});
  const stderr = t.mock.method(console, 'error', () => {});
  log('one\ntwo');
  log('three\nfour', true);
  for (const method of [stdout, stderr]) {
    assert.equal(method.mock.callCount(), 2);
    assert.ok(method.mock.calls.every(call => String(call.arguments[0]).startsWith(label + ' | ')));
  }
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./run.ts', import.meta.url))], {encoding: 'utf8'});
  assert.equal(cli.status, 1);
  assert.ok(cli.stderr.trim().split('\n').every(line => line.startsWith(label + ' | ')));
});
