import assert from 'node:assert/strict';

export const postgres = {
  serverVersion: '180006',
  settings: {max_wal_size: '8GB'},
  required: {autovacuum: 'on', fsync: 'on', synchronous_commit: 'on', wal_level: 'replica', shared_preload_libraries: ''},
} as const;

export const postgresArgs = Object.entries(postgres.settings).flatMap(([name, setting]) => ['-c', `${name}=${setting}`]);

export type PgSettings = Record<string, {value: string; source: string; unit: string | null}>;

export function verifySettings(settings: PgSettings) {
  const wal = settings.max_wal_size;
  // pg_settings reports max_wal_size in MB regardless of the input unit.
  assert.ok(wal?.unit === 'MB' && wal.value === String(parseInt(postgres.settings.max_wal_size, 10) * 1024) &&
    wal.source === 'command line', 'Effective PostgreSQL setting mismatch: max_wal_size');
  assert.ok(Object.entries(settings).every(([name, setting]) => name === 'max_wal_size' || setting.source !== 'command line'),
    'Unexpected PostgreSQL command-line override');
  for (const [name, value] of Object.entries(postgres.required)) {
    assert.ok(settings[name]?.value === value, `Effective PostgreSQL setting mismatch: ${name}`);
  }
  assert.ok(settings.server_version_num?.value === postgres.serverVersion, 'Effective PostgreSQL version mismatch');
}

const evidenceNames = [...Object.keys(postgres.required), 'server_version_num',
  'statement_timeout', 'checkpoint_timeout', 'max_wal_size', 'checkpoint_completion_target'];

export function settingsEvidence(settings: PgSettings) {
  return Object.fromEntries(evidenceNames.map(name => [name, settings[name]]));
}
