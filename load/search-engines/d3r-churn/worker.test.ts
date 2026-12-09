import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { names } from './cluster.ts';
import { full, modelLabel } from './design.ts';
import { options } from './options.ts';
import type { sequence as runSequence } from './sequence.ts';
import type { SessionSql } from './session.ts';

export { interval, lsnBytes, tick } from './sampler.ts';

const organization = '00000000-0000-4000-a000-000000000001';
const message = '00000000-0000-4000-a000-000000000002';
const failure = 'injected MODEL SQL failure';
let now = 0;
let failSql = false;

export const callerLock = () => ({session: 'test'});
export const loadManifest = () => ({frozen: {postgres: {settings: {}}}});
export const verifyProduct = () => {};
export const images = () => ({pg: 'test', app: 'test', k6: 'test'});
export const start = async () => ({placement: {}, appPassword: 'test'});
export const identity = () => ({settings: {}});
export const verifyMigrationHistory = () => {};
export const fixtureInputs = () => ({});
export const prepareBodies = async () => ({bodyPool: ['test body']});
export const freshFixture = async () => undefined;
export const recordFixtureRls = () => {};
export const provisionSendChannels = () => ({});
export const verifyRls = () => ({});
export const sequence: typeof runSequence = async (_mode, actions) => actions.model();
export const sampleWindow = async () => {};
export const sampleDiagnostics = async () => undefined;
const outsideModel = () => assert.fail('unexpected call outside the MODEL stage');
export { outsideModel as appSql, outsideModel as checkBodyHash, outsideModel as checkSearchScope,
  outsideModel as consistency, outsideModel as consistencyStage, outsideModel as maintenanceSql,
  outsideModel as refreshRestoredRole, outsideModel as searchStage, outsideModel as startApp, outsideModel as stopApp,
  outsideModel as verifyApp, outsideModel as verifyImage };

export async function withSession<T>(_container: string, _db: string, app: boolean, stage: string,
  work: (sql: SessionSql) => Promise<T>) {
  return work(async (sql, _label, timing) => {
    if (stage === `${modelLabel} planning`) {
      if (sql.startsWith('SELECT count(*)')) return '10';
      if (sql.startsWith('WITH picked')) return `Edit|${organization}|${message}`;
      assert.match(sql, /^(BEGIN|COMMIT)\b/);
      return '';
    }
    if (stage === `${modelLabel} sampling`) {
      assert.match(sql, /pg_current_wal_insert_lsn/);
      const at = '2026-12-01T00:00:00Z';
      const table = {n_tup_ins: 0, n_tup_upd: 0, n_live_tup: 0, n_dead_tup: 0, n_ins_since_vacuum: 0,
        autovacuum_count: 0, autoanalyze_count: 0, last_autovacuum: null, last_autoanalyze: null,
        total_autovacuum_time: 0, total_autoanalyze_time: 0};
      return JSON.stringify({at, lsn: '0/0', dbBytes: 10, dbStatsReset: null, bytes: {heap: 1, lookup: 1},
        terms: table, messages: table, vacuum: [], checkpointer: {stats_reset: at, num_timed: 0,
          num_requested: 0, num_done: 0, buffers_written: 0, write_time: 0, sync_time: 0}});
    }
    assert.equal(stage, modelLabel);
    assert.equal(app, true);
    if (sql === 'SELECT 1;') return '1';
    assert.match(sql, /UPDATE messages SET body=/);
    assert.ok(timing);
    const sent = now;
    // Complete the successful fake SQL at the window boundary to avoid the hour-long wait.
    now += failSql ? 1 : full.modelSeconds * 1000;
    timing(sent, now);
    if (failSql) throw new Error(failure);
    return `${organization}\n${message}\n0|0|0|0`;
  });
}

test('worker MODEL saves both W2 diagnostics under --out', async t => {
  const stubImports: Record<string, readonly string[]> = {
    'worker.ts': ['../d3r/rls.ts', '../d3r-leak/host.ts', './cluster.ts', './fixture.ts', './fixture-inputs.ts',
      './identity.ts', './manifest.ts', './search-scope.ts', './sequence.ts', './session.ts'],
    'model.ts': ['./session.ts'],
    'windows.ts': ['./session.ts', './pg-diagnostics.ts', './sampler.ts'],
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = Object.keys(stubImports).find(file => context.parentURL === new URL(file, import.meta.url).href);
      return parent && stubImports[parent].includes(specifier) ? {url: import.meta.url, shortCircuit: true} :
        nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const {worker} = await import('./worker.ts');
  t.mock.method(performance, 'now', () => now);

  for (const failed of [false, true]) {
    await t.test(failed ? 'after MODEL SQL rejects' : 'after MODEL completes', async t => {
      now = 1_000;
      failSql = failed;
      const out = mkdtempSync(join(tmpdir(), 'd3r-churn-model-'));
      t.after(() => rmSync(out, {recursive: true}));
      const args = options(['--rehearsal', `--out=${out}`, `--app-image=sha256:${'0'.repeat(64)}`]);
      const previousExitCode = process.exitCode;
      let exitCode;
      try {
        await worker({...args, rows: 10}, names());
        exitCode = process.exitCode;
      } finally {
        process.exitCode = previousExitCode;
      }

      const read = (name: string) => {
        const path = join(args.out, name);
        assert.ok(existsSync(path), `Missing ${name} under --out`);
        return readFileSync(path, 'utf8');
      };
      const dispatch = JSON.parse(read('w2-model-dispatch.json'));
      const sessions = read('w2-model-sessions.csv').trimEnd().split('\n');
      const sampling = JSON.parse(read('w2-model-samples.json'));
      const evidence = JSON.parse(read('evidence.json'));
      assert.equal(dispatch.planned, 1);
      assert.equal(dispatch.cutoffUs, full.modelSeconds * 1_000_000);
      assert.equal(dispatch.stop.firstUndispatched, 1);
      assert.equal(dispatch.windowTimer?.outcome, failed ? undefined : 'fired');
      assert.equal(sessions.length, 2);
      const [slot, kind, session, ...timing] = sessions[1].split(',');
      const completedUs = failed ? 1_000 : dispatch.cutoffUs;
      assert.deepEqual([slot, kind], ['0', 'Edit']);
      assert.ok(Number(session) >= 1 && Number(session) <= full.modelSessions);
      assert.deepEqual(timing, ['0', '0', String(completedUs), String(completedUs), failed ? 'sql_error' : 'ok']);
      assert.equal(sampling.label, modelLabel);
      assert.equal(sampling.samples[0].second, 0);
      assert.deepEqual(evidence.errors, failed ? [failure] : []);
      assert.equal(evidence.progress[modelLabel], failed ? 'RUNNING' : 'COMPLETE');
      assert.equal(exitCode, failed ? 1 : previousExitCode);
    });
  }
});
