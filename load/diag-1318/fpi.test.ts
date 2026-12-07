import assert from 'node:assert/strict';
import test from 'node:test';
import { imageLocator } from './fpi.ts';

test('PG18 emits one backup block reference per full-page image', () => {
  assert.equal(imageLocator('\tblkref #0: rel 1663/17158/826 fork main blk 0 (FPW); hole: offset: 32, length: 8000'), '1663/17158/826');
  assert.equal(imageLocator('\tblkref #0: rel 1663/17158/826 fork main blk 0'), undefined);
  assert.throws(() => imageLocator('\tblkref #0: unexpected (FPW)'), /unreadable/);
});
