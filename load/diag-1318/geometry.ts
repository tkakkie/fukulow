import assert from 'node:assert/strict';

const tupleTarget = 159_760_000;
const tailTarget = 57_891;
const maxFreezeAge = 10_000_000;
const near = (n: number, target: number, ratio: number) => Math.abs(n - target) <= target * ratio;

export const geometrySql = `SELECT jsonb_build_object('tuples', c.reltuples, 'pages', c.relpages,
  'visible', vm.all_visible, 'frozen', vm.all_frozen, 'catalogVisible', c.relallvisible, 'catalogFrozen', c.relallfrozen,
  'heapPages', pg_relation_size(c.oid) / current_setting('block_size')::int, 'inserts', s.n_ins_since_vacuum,
  'freezeXid', c.relfrozenxid::text, 'freezeAge', age(c.relfrozenxid), 'options', coalesce(c.reloptions, '{}'))
 FROM pg_class c JOIN pg_stat_user_tables s ON s.relid=c.oid CROSS JOIN LATERAL pg_visibility_map_summary(c.oid) vm
 WHERE c.oid='public.message_search_terms'::regclass;`;

export type Geometry = {
  tuples: number; pages: number; visible: number; frozen: number; catalogVisible: number; catalogFrozen: number;
  heapPages: number; inserts: number; freezeXid: string; freezeAge: number; options: string[];
};
export function checkGeometry(row: Geometry, small = false, baseline?: Geometry) {
  assert.ok(Number.isFinite(row.tuples) && row.tuples > 0 &&
    [row.pages, row.heapPages, row.visible, row.frozen].every(n => Number.isSafeInteger(n) && n > 0),
    'invalid term heap geometry');
  assert.ok(row.pages === row.heapPages && row.catalogVisible === row.visible && row.catalogFrozen === row.frozen &&
    row.frozen < row.visible && row.visible < row.heapPages, 'term visibility map or catalog drift');
  const unfrozen = row.pages - row.frozen;
  const nonvisible = row.pages - row.visible;
  const density = row.tuples / row.pages;
  assert.ok(small || near(row.tuples, tupleTarget, .01), 'term reltuples outside 159.76M ±1%');
  assert.ok(small || (100 * unfrozen >= 17 * row.pages && 100 * unfrozen <= 18 * row.pages), 'term unfrozen fraction outside 0.17–0.18');
  assert.ok(small || near(nonvisible, tailTarget, .01), 'nonvisible term pages outside 57,891 ±1%');
  assert.ok(density >= 84 && density <= 89, 'term heap density outside 84–89 rows/page');
  assert.equal(row.inserts, 0, 'term inserts-since-vacuum must start at zero');
  assert.ok(/^\d+$/.test(row.freezeXid) && Number(row.freezeXid) >= 3 &&
    Number.isSafeInteger(row.freezeAge) && row.freezeAge >= 0 && row.freezeAge <= maxFreezeAge, 'term freeze age drift');
  assert.deepEqual(row.options, [], 'term reloptions must start at defaults');
  if (baseline) {
    assert.ok(row.freezeAge >= baseline.freezeAge, 'term freeze age went backwards');
    assert.deepEqual({...row, freezeAge: baseline.freezeAge}, baseline, 'term geometry or freeze XID changed from the artifact');
  }
  return {u: unfrozen / row.pages, nonvisible, density};
}

export function checkZonePlacement(sql: (query: string) => string, geometry: Geometry, record: (data: unknown) => void) {
  const drift = Number(sql(`SELECT count(*) FROM pg_visibility_map('public.message_search_terms'::regclass)
    WHERE all_visible <> (blkno < ${geometry.visible}) OR all_frozen <> (blkno < ${geometry.frozen});`));
  record({drift});
  assert.equal(drift, 0, 'term pages are outside the registered freeze and visibility zones');
}
