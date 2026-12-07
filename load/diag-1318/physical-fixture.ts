import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { snapshotFile, stageSnapshot } from '../search-engines/d3r/snapshot.ts';
import { command } from '../slice5/stack.ts';
import { uuid, type fixtureInput } from './fixture.ts';
import { type Geometry, checkGeometry, checkZonePlacement, geometrySql } from './geometry.ts';
import { startingState, verifyRestoredSearch } from './fixture-state.ts';
import { type SearchEvidence, checkSearchEvidence } from './comparability.ts';
import { stageSHash } from './plan.ts';
import { restoreList } from './prepare.ts';
import { preserveSnapshot } from './snapshot-backup.ts';
import { dbImage, template, type createStack } from './stack.ts';
import type { ownership } from './ownership.ts';

type Stack = Awaited<ReturnType<typeof createStack>>;
type Owner = ReturnType<typeof ownership>;
const digest = /^[a-f0-9]{64}$/;
const manifestFile = 'fixture-manifest.json';
export type Manifest = {
  version: 1; dbImage: string; appImage: string; revision: string; sourceRevision: string; sourceSha256: string; stageSHash: string;
  small: boolean; organization: string; bytes: number; geometry: Geometry; search: SearchEvidence; startingState: string;
  snapshot: Awaited<ReturnType<typeof preserveSnapshot>>;
};

export async function restoreData(db: string, dump: string, resources: Owner, signal: AbortSignal) {
  resources.assertOwned('container', db);
  const fd = openSync(dump, 'r');
  try {
    const toc = await new Promise<string>((resolve, reject) => {
      const child = spawn('docker', ['exec', '-i', db, 'pg_restore', '--list'], {signal, stdio: [fd, 'pipe', 'inherit']});
      let raw = '';
      child.stdout!.setEncoding('utf8').on('data', chunk => raw += chunk);
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve(raw) : reject(new Error('W1 pg_restore --list failed')));
    });
    command('docker', ['exec', '-i', db, 'sh', '-ec', 'cat > /tmp/stage-w-restore.list'], restoreList(toc));
  } finally { closeSync(fd); }
  const input = openSync(dump, 'r');
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c session_replication_role=replica', db,
        'pg_restore', '--exit-on-error', '--single-transaction', '--no-owner', '--no-privileges',
        '--use-list=/tmp/stage-w-restore.list', '-U', 'fukulow', '-d', template],
      {signal, stdio: [input, 'ignore', 'inherit']});
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error('W1 selective pg_restore failed')));
    });
  } finally { closeSync(input); }
}

export const systemIdentifier = (stack: Pick<Stack, 'admin'>) => stack.admin('SELECT system_identifier FROM pg_control_system();');
export function readGeometry(stack: Pick<Stack, 'sql'>, database: string, small: boolean, record: (r: unknown) => void, baseline?: Geometry) {
  const row: Geometry = JSON.parse(stack.sql(database, geometrySql));
  record(row);
  checkGeometry(row, small, baseline);
  // pg_visibility_map reads VM bits without scanning the term heap.
  if (baseline) checkZonePlacement(query => stack.sql(database, query), row, () => {});
  return row;
}

export async function capture(out: string, stack: Stack, resources: Owner, fixture: Awaited<ReturnType<typeof fixtureInput>>,
  appImage: string, revision: string, geometry: Geometry, search: SearchEvidence, state: string, signal: AbortSignal): Promise<Manifest> {
  signal.throwIfAborted();
  resources.assertOwned('container', stack.db);
  stack.admin(`ALTER DATABASE ${template} ALLOW_CONNECTIONS false;
    ALTER ROLE fukulow_app PASSWORD NULL;
    ALTER ROLE fukulow PASSWORD NULL;
    CHECKPOINT;`);
  const snapshot = await preserveSnapshot(stack.db, out, systemIdentifier(stack), signal);
  return {version: 1, dbImage, appImage, revision, sourceRevision: fixture.commit, sourceSha256: fixture.sha256,
    stageSHash, small: fixture.small, organization: fixture.organization, bytes: stack.bytes, geometry, search, startingState: state, snapshot};
}

export function manifestBinding(record: Manifest, appImage: string, revision: string, small: boolean) {
  assert.ok(record.version === 1 && record.dbImage === dbImage && record.stageSHash === stageSHash &&
    record.appImage === appImage && record.revision === revision, 'physical fixture manifest pins differ');
  assert.ok(typeof record.small === 'boolean' && (!record.small || small), 'Stage W requires a full artifact');
  assert.match(record.sourceRevision, /^[a-f0-9]{40}$/);
  assert.match(record.sourceSha256, digest);
  assert.match(record.organization, uuid);
  assert.match(record.startingState, /^[a-f0-9]{32}$/);
  assert.ok(record.snapshot.file === snapshotFile && /^\d+$/.test(record.snapshot.systemIdentifier) &&
    Number.isSafeInteger(record.bytes) && record.bytes > 0, 'unreadable physical fixture identity');
  checkGeometry(record.geometry, record.small);
  checkSearchEvidence(record.search, record.small);
}

export async function physicalInput(dir: string, sha256: string, app: string, revision: string, small = false) {
  assert.match(sha256, digest);
  const raw = readFileSync(join(dir, manifestFile));
  assert.equal(createHash('sha256').update(raw).digest('hex'), sha256, 'physical fixture manifest checksum mismatch');
  const manifest: Manifest = JSON.parse(raw.toString('utf8'));
  manifestBinding(manifest, app, revision, small);
  const directory = await stageSnapshot(join(dir, snapshotFile), manifest.snapshot);
  return {manifest, directory, sha256};
}

export function verifyRestored(stack: Pick<Stack, 'admin' | 'sql'>, manifest: Manifest, record: (r: unknown) => void) {
  assert.equal(systemIdentifier(stack), manifest.snapshot.systemIdentifier, 'restored cluster identity drift');
  assert.equal(stack.admin(`SELECT NOT datallowconn FROM pg_database WHERE datname='${template}';`), 't',
    'restored template must reject connections');
  stack.admin(`ALTER DATABASE ${template} ALLOW_CONNECTIONS true;`);
  try {
    const restored = readGeometry(stack, template, manifest.small, record, manifest.geometry);
    assert.ok(restored.freezeAge - manifest.geometry.freezeAge <= 5_000, 'restored freeze age drift exceeds setup transactions');
    const sql = (query: string) => stack.sql(template, query);
    assert.equal(startingState(sql, manifest.organization), manifest.startingState, 'restored W1 starting state differs');
    verifyRestoredSearch(sql, manifest.organization, manifest.sourceRevision, restored.visible, manifest.search);
  } finally { stack.admin(`ALTER DATABASE ${template} ALLOW_CONNECTIONS false;`); }
}

export function publish(out: string, manifest: Manifest) {
  writeFileSync(join(out, manifestFile), JSON.stringify(manifest, null, 2) + '\n', {flag: 'wx'});
}
