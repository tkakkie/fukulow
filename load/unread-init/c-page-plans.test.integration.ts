import test from 'node:test';
import { cFixture, cMatrix, pointId } from './c-fixture.ts';
import { noControl } from './c-control.ts';
import { planTrial } from './c-plan-trial.ts';
import { cReadSql } from './c-read-sql.ts';
import { Database } from './database.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('production projection keeps position scans within the page bound', { timeout: 120_000 }, async t => {
  const out = mkdtempSync(join(tmpdir(), 'unread-page-plans-'));
  const db = new Database();
  try {
    db.start();
    await db.ready();
    db.migrate('c_base');
    const sql = cReadSql(file => readFileSync(new URL(`../../server/src/${file}`, import.meta.url), 'utf8'));
    const points = cMatrix(false);
    for (const [index, enabled] of [[0, false], [5, false], [7, true], [11, true]] as const) {
      const point = points[index];
      const id = `${pointId(point)}-${enabled ? 'c' : 'eager'}`;
      await t.test(id, async () => {
        await planTrial(db, point, cFixture(point), enabled, sql, stage => join(out, `${id}-${stage}.jsonl.gz`),
          () => {}, noControl, reason => { throw new Error(reason); }, join(out, `${id}-nested.log.gz`));
      });
    }
  } finally {
    db.cleanup();
    rmSync(out, { recursive: true, force: true });
  }
});
