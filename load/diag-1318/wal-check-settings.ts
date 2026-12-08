import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { settingsSql, validateSettings } from './stack.ts';
import type { WalSize } from './wal-check-report.ts';

export function walSettings(admin: (query: string) => string) {
  const baseline = validateSettings(admin(settingsSql));
  const others = (rows: typeof baseline) => rows.filter(row => row.name !== 'max_wal_size');
  assert.equal(baseline.find(row => row.name === 'log_checkpoints')?.setting, 'on', 'checkpoint logging must already be on');
  const read = (sql: typeof admin) => {
    const rows = JSON.parse(sql(settingsSql)) as typeof baseline;
    assert.deepEqual(others(rows), others(baseline), 'pg_settings changed outside max_wal_size');
    const max = rows.filter(row => row.name === 'max_wal_size');
    assert.equal(max.length, 1, 'missing or duplicate max_wal_size');
    return {rows, max: max[0]};
  };
  const matches = (row: typeof baseline[number], gb: WalSize) => row.setting === String(1024 * gb) && row.source === 'configuration file';
  return {
    check(sql: typeof admin, gb: WalSize) {
      const {rows, max} = read(sql);
      assert.ok(matches(max, gb), `wrong effective max_wal_size for ${gb} GB cell`);
      return rows;
    },
    async apply(gb: WalSize, signal: AbortSignal) {
      signal.throwIfAborted();
      assert.ok(gb === 1 || gb === 16, 'unregistered max_wal_size');
      admin(`ALTER SYSTEM SET max_wal_size = '${gb}GB';`);
      assert.equal(admin('SELECT pg_reload_conf();'), 't', 'PostgreSQL rejected reload');
      const until = performance.now() + 5000;
      do {
        signal.throwIfAborted();
        const {rows, max} = read(admin);
        if (matches(max, gb)) return rows;
        await sleep(50, undefined, {signal});
      } while (performance.now() < until);
      throw new Error(`reload did not apply max_wal_size=${gb}GB`);
    },
  };
}
