import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readExtensionPins, restoreExtension } from './c-extension.ts';
import { cOptions } from './c-options.ts';

test('C extensions use the parent commit and require matching HEAD and optional --revision', t => {
  const parent = mkdtempSync(join(tmpdir(), 'c-extension-test-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const revision = 'a'.repeat(40);
  const otherRevision = 'b'.repeat(40);
  const pins = { product: { commit: revision } };
  writeFileSync(join(parent, 'pins.json'), JSON.stringify(pins));

  const point = 'public-10000x1000-at-cutoff';
  const readPins = (head: string, ...extra: string[]) => {
    const { args } = cOptions(['--extend', parent, '--points', point, ...extra]);
    return readExtensionPins(args.extend!, head, args.revision);
  };
  assert.deepEqual(readPins(revision), { pins, revision });
  assert.deepEqual(readPins(revision, '--revision', revision), { pins, revision });
  assert.throws(() => readPins(revision, '--revision', otherRevision), /--revision must match the commit pinned/);
  assert.throws(() => readPins(otherRevision), /HEAD to match the commit pinned/);
  assert.throws(() => readPins(otherRevision, '--revision', revision), /HEAD to match the commit pinned/);
  assert.throws(() => restoreExtension(parent, point, otherRevision), /HEAD to match the commit pinned/);
});
