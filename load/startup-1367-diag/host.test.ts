import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { claim, refuseBusy } from './host.ts';
import { label } from './plan.ts';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'fukulow-host-unit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const out = join(directory, 'run');
  mkdirSync(out);
  return { busy: join(directory, 'HOST-BUSY'), out };
}

test('an existing HOST-BUSY prevents both preflight and claim', (t) => {
  const { busy, out } = fixture(t);
  writeFileSync(busy, 'other owner');
  assert.throws(() => refuseBusy(busy), /HOST-BUSY already exists/);
  assert.throws(() => claim(out, busy), { code: 'EEXIST' });
  assert.equal(readFileSync(busy, 'utf8'), 'other owner');
});

test('claim links the marker and release removes the busy entry', (t) => {
  const { busy, out } = fixture(t);
  refuseBusy(busy);
  const owner = claim(out, busy);
  const marker = join(out, 'host-claim');
  assert.equal(lstatSync(busy).ino, lstatSync(marker).ino);
  assert.equal(readFileSync(busy, 'utf8'), `${label}\npid=${process.pid}\nout=${out}\n`);
  owner.assertOwned();
  owner.release();
  assert.equal(lstatSync(busy, { throwIfNoEntry: false }), undefined);
  assert.ok(lstatSync(marker).isFile());
});

test('ownership checks reject a replaced HOST-BUSY and leave the replacement in place', (t) => {
  const { busy, out } = fixture(t);
  const owner = claim(out, busy);
  unlinkSync(busy);
  writeFileSync(busy, 'replacement');
  assert.throws(() => owner.assertOwned(), /HOST-BUSY missing or replaced/);
  assert.throws(() => owner.release(), /HOST-BUSY missing or replaced/);
  assert.equal(readFileSync(busy, 'utf8'), 'replacement');
});
