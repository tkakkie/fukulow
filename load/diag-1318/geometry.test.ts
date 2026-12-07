import assert from 'node:assert/strict';
import test from 'node:test';
import { checkGeometry, type Geometry } from './geometry.ts';

const row: Geometry = {tuples: 159_760_000, pages: 1_856_000, heapPages: 1_856_000, visible: 1_798_109,
  catalogVisible: 1_798_109, frozen: 1_531_200, catalogFrozen: 1_531_200,
  inserts: 0, freezeXid: '999', freezeAge: 30, options: []};

test('W1 starting geometry checks each study target independently', () => {
  assert.equal(checkGeometry(row).u, .175);
  for (const fraction of [.17, .18]) {
    const frozen = Math.round(row.pages * (1 - fraction));
    const measured = {...row, frozen, catalogFrozen: frozen};
    assert.equal(checkGeometry(measured).u, fraction);
    const offset = fraction === .17 ? 1 : -1;
    assert.throws(() => checkGeometry({...measured, frozen: frozen + offset, catalogFrozen: frozen + offset}), /unfrozen fraction/);
  }
  const cases: [Partial<Geometry>, RegExp][] = [
    [{tuples: -1}, /invalid term heap/], [{tuples: 161_358_000}, /reltuples/],
    [{heapPages: row.pages + 1}, /visibility map or catalog/], [{catalogVisible: row.visible + 1}, /visibility map or catalog/],
    [{catalogFrozen: row.frozen - 1}, /visibility map or catalog/],
    [{frozen: 1_500_000, catalogFrozen: 1_500_000}, /unfrozen fraction/],
    [{frozen: 1_541_000, catalogFrozen: 1_541_000}, /unfrozen fraction/],
    [{visible: 1_797_500, catalogVisible: 1_797_500}, /nonvisible term pages/],
    [{visible: 1_798_700, catalogVisible: 1_798_700}, /nonvisible term pages/],
    [{inserts: 1}, /inserts-since-vacuum/], [{freezeAge: 10_000_001}, /freeze age/],
    [{freezeAge: -1}, /freeze age/], [{freezeXid: '2'}, /freeze age/],
    [{options: ['autovacuum_enabled=false']}, /reloptions/],
    [{pages: 1_941_000, heapPages: 1_941_000, visible: 1_883_109, catalogVisible: 1_883_109,
      frozen: 1_601_325, catalogFrozen: 1_601_325}, /heap density/],
  ];
  for (const [patch, error] of cases) assert.throws(() => checkGeometry({...row, ...patch}), error);
});

test('physical restore and FILE_COPY agree exactly on geometry, with bounded forward XID age', () => {
  assert.doesNotThrow(() => checkGeometry({...row, freezeAge: 40}, false, row));
  assert.throws(() => checkGeometry({...row, freezeAge: 29}, false, row), /went backwards/);
  for (const patch of [{tuples: row.tuples + 1}, {freezeXid: '1000'},
    {visible: row.visible - 1, catalogVisible: row.visible - 1},
    {frozen: row.frozen - 1, catalogFrozen: row.frozen - 1}]) {
    assert.throws(() => checkGeometry({...row, ...patch}, false, row), /changed from the artifact/);
  }
});

test('three zones must be contiguous even when their aggregate page totals agree', async () => {
  const {checkZonePlacement} = await import('./geometry.ts');
  assert.doesNotThrow(() => checkZonePlacement(() => '0', row, () => {}));
  assert.throws(() => checkZonePlacement(() => '2', row, () => {}), /outside the registered/);
});
