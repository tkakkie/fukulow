import assert from 'node:assert/strict';
import test from 'node:test';
import { validUbuntuPartDPath } from './ubuntu-part-d.ts';

test('Part D accepts the libtest binary path of both Cargo layouts', () => {
  assert.equal(validUbuntuPartDPath('target/release/deps/fukulow_server-bf85c1de72bdca95'), true);
  assert.equal(validUbuntuPartDPath('target/release/build/fukulow-server/3af12ed77c7742ce/out/fukulow_server-3af12ed77c7742ce'), true);
});

test('Part D rejects other binaries, mismatched hashes and escaping paths', () => {
  for (const path of [
    'target/release/build/fukulow-server/3af12ed77c7742ce/out/fukulow_server-0000000000000000',
    'target/release/build/other/3af12ed77c7742ce/out/fukulow_server-3af12ed77c7742ce',
    'target/release/build/fukulow-server/3af12ed77c7742ce/fukulow_server-3af12ed77c7742ce',
    'target/debug/deps/fukulow_server-bf85c1de72bdca95',
    'target/release/deps/fukulow_api-bf85c1de72bdca95',
    'target/release/deps/../../../bin/sh',
    '/slice5-source/target/release/deps/fukulow_server-bf85c1de72bdca95',
    '',
  ]) assert.equal(validUbuntuPartDPath(path), false, path);
});
