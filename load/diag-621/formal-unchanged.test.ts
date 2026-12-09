// The formal path (#515 slice 5, which F1 would rerun) must not pick up the diagnostic order or checkpoint.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { dbSettings, rounds, thresholds, validity } from '../slice5/config.ts';

const root = new URL('../', import.meta.url);
const sources = (dir: string) => readdirSync(new URL(dir + '/', root), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
  .map(entry => {
    const file = relative(fileURLToPath(root), posix.join(entry.parentPath, entry.name));
    return [file, readFileSync(new URL(file, root), 'utf8')] as const;
  });

const helperImports = new Set(['slice5/config.ts', 'slice5/fixture.ts', 'slice5/stack.ts']);
const walImports = new Set([
  'harness-core/frequency-container-args.ts', 'log-compare/diagnostics.ts',
  'search-engines/bench.ts', 'search-engines/runtime.ts', 'search-engines/seed.ts',
  'search-engines/d3r/engine.ts', 'search-engines/d3r/manifest.ts', 'search-engines/d3r/path.ts', 'search-engines/d3r/rls.ts',
  'search-engines/d3r/session.ts', 'slice5/child.ts', 'slice5/ubuntu-placement.ts',
  'sql-probes/515-send/client.ts', 'sql-probes/515-send/config.ts', 'sql-probes/515-send/window.ts',
]);
const w1FixtureImports = new Set(['search-engines/d3r/path.ts', 'search-engines/runtime.ts']);

function localImports(file: string, source: string) {
  return ts.preProcessFile(source, true, true).importedFiles
    .map(ref => ref.fileName)
    .filter(specifier => specifier.startsWith('.'))
    .map(specifier => posix.join(posix.dirname(file), specifier));
}

function checkDiagnosticImports(file: string, source: string) {
  for (const imported of localImports(file, source)) {
    assert.ok(imported.startsWith('diag-621/') || helperImports.has(imported) ||
      (file.startsWith('diag-621/wal/') && walImports.has(imported)) ||
      (file.startsWith('diag-621/w1-fixture/') && w1FixtureImports.has(imported)),
    `${file} cannot import ${imported}`);
  }
}

function checkFormalImports(file: string, source: string) {
  for (const imported of localImports(file, source))
    assert.ok(!imported.startsWith('diag-621/'), `${file} cannot import ${imported}`);
}

test('formal rounds, thresholds, validity rules and DB settings are unchanged', () => {
  assert.deepEqual(rounds, [['B', 'A'], ['A', 'B'], ['B', 'A']]);
  assert.deepEqual(thresholds, { sendP95Ratio: 1.10, acceptedRatio: 0.90, walPerOpRatio: 1.15, storagePerMessageRatio: 1.25,
    maxAcceptedRatio: 0.90, replayP95Ratio: 1.10, replayP95LimitMs: 100, timelineP95LimitMs: 100, spread: 0.10, vacuumDecisionRatio: 1.25 });
  assert.deepEqual(validity, { minimumOfferedFraction: 0.95, maxSampleGapMs: 2500 });
  assert.deepEqual(dbSettings, { max_wal_size: '8GB', checkpoint_timeout: '30min' });
});

test('formal source stays independent of diagnostics and diagnostics import only allowlisted helpers', () => {
  for (const [file, source] of sources('slice5')) checkFormalImports(file, source);
  for (const [file, source] of sources('diag-621')) checkDiagnosticImports(file, source);
});

test('import guard rejects new dependencies in nested diagnostic and formal sources', () => {
  assert.throws(() => checkDiagnosticImports('diag-621/wal/sub/example.ts',
    'export { rounds } from "../../../slice5/judge.ts"'), /cannot import slice5\/judge/);
  assert.throws(() => checkDiagnosticImports('diag-621/example.ts',
    'import("../slice5/child.ts")'), /cannot import slice5\/child/);
  assert.throws(() => checkFormalImports('slice5/sub/example.ts',
    'import("../../diag-621/wal/wal-options.ts")'), /cannot import diag-621/);
});
