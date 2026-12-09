import { readdirSync, readFileSync } from 'node:fs';
import type { Postgres } from './docker.ts';
import type { Scale } from './options.ts';

export const repo = new URL('../../../', import.meta.url);
const migrations = new URL('server/migrations/', repo);
const loadSql = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const churnBatches = 10;

export function fixtureSize(scale: Scale) {
  return { baseMessages: scale === 'small' ? 4_000 : 400_000, churnBatches,
    churnBatchSize: scale === 'small' ? 180 : 18_000, ties: 90 };
}

export function buildSteps(size: ReturnType<typeof fixtureSize>) {
  const migrationFiles = readdirSync(migrations).filter(file => file.endsWith('.sql')).sort();
  const steps: [string, (db: Postgres) => Promise<unknown>][] = [
    ['Create fukulow_app and apply server/migrations/*.sql then deploy/db-grants.sql', async db => {
      await db.createAppRole();
      for (const file of migrationFiles)
        await db.psql(readFileSync(new URL(file, migrations), 'utf8'), { transaction: true });
      await db.psql(readFileSync(new URL('deploy/db-grants.sql', repo), 'utf8'));
    }],
    ['Load #1303 Organizations, Members and Channels', async ({ psql }) => {
      await psql(loadSql('00-setup.sql'));
      await psql(loadSql('01-other-org-sender.sql'));
    }],
    [`Load ${size.baseMessages} base Messages and the other-Organization Message`, ({ psql }) =>
      psql(loadSql('10-base-messages.sql'), { variables: { base_rows: size.baseMessages } })],
    ['Backfill base terms in 8 partitions, rebuild both indexes, then VACUUM (ANALYZE)', async ({ psql }) => {
      // The WAL comparison needs the indexed baseline even when checkout migrations already dropped it.
      await psql(`DROP INDEX message_search_terms_lookup; DROP INDEX IF EXISTS message_search_terms_maintenance;
        ALTER TABLE message_search_terms SET (autovacuum_enabled = false);`, { transaction: true });
      const backfill = loadSql('20-base-terms.sql');
      await Promise.all(Array.from({ length: 8 }, (_, partition) => psql(backfill, { variables: { partition } })));
      await psql(`SET maintenance_work_mem = '2GB';
        CREATE UNIQUE INDEX message_search_terms_lookup
          ON public.message_search_terms (organization_id, channel_id, term, created_at DESC, message_id DESC);
        CREATE INDEX message_search_terms_maintenance ON public.message_search_terms (organization_id, message_id);`,
      { transaction: true });
      await psql('VACUUM (ANALYZE) messages;\nVACUUM (ANALYZE) message_search_terms;');
    }],
    [`Load ${churnBatches} churn batches of ${size.churnBatchSize} Sends with VACUUM (ANALYZE) after batch 9`, async ({ psql }) => {
      const churn = loadSql('30-churn.sql');
      for (let batch = 0; batch < churnBatches; batch++) {
        await psql(churn, { variables: { lo: batch * size.churnBatchSize + 1, hi: (batch + 1) * size.churnBatchSize } });
        if (batch === 8) await psql('VACUUM (ANALYZE) message_search_terms;\nVACUUM (ANALYZE) messages;');
      }
      await psql('ANALYZE messages;\nANALYZE message_search_terms;');
    }],
    [`Load ${size.ties} tie Messages and their terms`, ({ psql }) => psql(loadSql('35-ties.sql'))],
  ];
  return steps;
}
