import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { config } from './config.ts';
import { validateStatementFixtureCommits } from './statement-fixture-provenance.ts';

const candidate = 'a'.repeat(40);
const baseline = config.replay.arms.B;
const other = 'b'.repeat(40);

function fixtures(t: TestContext, b: string = baseline) {
  const dir = mkdtempSync(join(tmpdir(), '629-statement-fixtures-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'statements-a.sql'), `-- Arm A (${candidate})\nSELECT 1;\n`);
  writeFileSync(join(dir, 'statements-b.sql'), `-- Arm B (${b})\nSELECT 1;\n`);
  return pathToFileURL(dir + sep);
}

test('statement fixture validation accepts matching candidate and baseline headers', t => {
  assert.doesNotThrow(() => validateStatementFixtureCommits(candidate, fixtures(t)));
});

test('statement fixture validation rejects a mismatched candidate SHA', t => {
  assert.throws(() => validateStatementFixtureCommits(other, fixtures(t)),
    new RegExp(`fixtures/statements-a\\.sql.*${other}.*${candidate}.*Regenerate the fixture`));
});

test('statement fixture validation rejects a mismatched baseline header', t => {
  assert.throws(() => validateStatementFixtureCommits(candidate, fixtures(t, other)),
    new RegExp(`fixtures/statements-b\\.sql.*${baseline}.*${other}.*Regenerate the fixture`));
});
