import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { docker, save } from '../bench.ts';
import { verifyRls } from '../d3r/rls.ts';
import { appSessionSettings } from '../manifest.ts';
import { callerLock } from '../d3r-leak/host.ts';
import * as archives from './archive.ts';
import { appSql, images as resolveImages, maintenanceSql, refreshRestoredRole, start, startApp, stopApp, verifyApp, verifyImage, type Names } from './cluster.ts';
import { db, full, modelLabel, sessionOverrides, stages, appSettings } from './design.ts';
import { checkBodyHash, consistency, freshFixture, prepareBodies, recordFixtureRls, verifyMigrationHistory } from './fixture.ts';
import { fixtureInputs } from './fixture-inputs.ts';
import { identity } from './identity.ts';
import { loadManifest, verifyProduct } from './manifest.ts';
import { planModel, runModel } from './model.ts';
import type { Options } from './options.ts';
import type { Evidence } from './report.ts';
import { checkSearchScope, provisionSendChannels, type ScopeIdentity } from './search-scope.ts';
import { consistencyStage, searchStage, sequence, type RunStage } from './sequence.ts';
import { withSession } from './session.ts';
import { sessionEvidence, type SessionEvidence } from './session-evidence.ts';
import { capture } from './snapshot.ts';
import { idle, maintenance, monitor, sends } from './windows.ts';

export function worker(args: Options, resources: Names) {
  const sqlGroups: SessionEvidence = {snapshots: [], other: [], failures: [], omitted: 0};
  return sessionEvidence.run(sqlGroups, () => run(args, resources, sqlGroups));
}

async function run(args: Options, resources: Names, sqlGroups: SessionEvidence) {
  const diagnostics: NonNullable<Evidence['diagnostics']> = {};
  const progress: Evidence['progress'] = {};
  const searchScopes: NonNullable<Evidence['searchScopes']> = {};
  const evidence: Evidence = {snapshots: [], diagnostics, windows: {}, checks: {}, errors: [], sqlGroups, progress, searchScopes};
  const persist = () => save(join(args.out, 'evidence.json'), evidence);
  const smoke = args.mode === 'smoke';
  const note = (message: string) => console.log(`${stages[args.mode]} | ${message}`);
  const track = async <T>(stage: RunStage, work: () => Promise<T>) => {
    progress[stage] = 'RUNNING';
    persist();
    const value = await work();
    progress[stage] = 'COMPLETE';
    persist();
    return value;
  };
  const recordScope = (stage: RunStage | 'Base fixture') => (scope: ScopeIdentity) => {
    searchScopes[stage] = scope;
    persist();
  };
  try {
    const manifest = loadManifest();
    verifyProduct();
    const images = resolveImages(args);
    const expected = fixtureInputs(args.rows, images.pg);
    const stage = join(args.out, 'staged-backfill');
    let receipt;
    if (args.from) {
      mkdirSync(stage, {mode: 0o700});
      receipt = await archives.loadArchive(args.from, stage, expected);
    }
    note(receipt ? 'Restoring the verified Phase A backfill' : 'Preparing the Phase A fixture');
    const session = smoke ? undefined : callerLock().session;
    const live = await start(resources, images, args.out, session, receipt ? stage : undefined);
    save(join(args.out, 'placement.json'), live.placement);
    evidence.initial = identity(resources, images);
    verifyMigrationHistory(resources);
    save(join(args.out, 'settings.json'), {postgresOverrides: manifest.frozen.postgres.settings,
      postgresEffective: evidence.initial.settings, sessionOverrides, appSettings});
    if (receipt) {
      refreshRestoredRole(resources, live.appPassword);
      assert.equal(archives.systemIdentifier(resources), receipt.snapshot.systemIdentifier, 'Restored system identifier mismatch');
      const verified = await consistency(resources, args.rows, 'Restored backfill verification');
      save(join(args.out, 'restored-backfill.json'), {receipt, verified});
      assert.ok(verified.equal && verified.termRows === receipt.record.termRows, 'Restored backfill verification mismatch');
      save(join(args.out, 'normalization.json'), receipt.normalized);
      rmSync(stage, {recursive: true});
    }
    const {tsv, bodyPool, bodyHash} = await prepareBodies(args.out, args.rows, !!receipt, smoke ? 1 : full.rate * full.sendSeconds);
    if (receipt) rmSync(tsv);
    const fresh = receipt ? undefined : await freshFixture(resources, args.rows, args.out, tsv);
    recordFixtureRls(resources, args.rows, args.out);
    evidence.backfillVerified = true;
    persist();
    if (args.preserve && fresh) {
      await archives.preserve(resources, args.out, expected, fresh.record, fresh.normalized);
      docker('exec', resources.server, 'rm', '-rf', '/tmp/backfill');
    }
    const scopeSql = (text: string) => appSql(resources, text);
    const {sendIds, expected: expectedScope} = provisionSendChannels(scopeSql, recordScope('Base fixture'));
    let messageCount = args.rows;
    await sequence(args.mode, {
      checkScope: stage => checkSearchScope(scopeSql, stage, expectedScope, recordScope(stage)),
      sql: async (text, label) => {
        if (!label) await maintenanceSql(resources.client, text);
        else await track(label, async () => {
          if (smoke) await maintenanceSql(resources.client, text);
          else evidence.windows[label] = await maintenance(resources.client, args, label, text);
        });
      },
      snapshot: async id => {
        const stage = searchStage(id);
        note(`${id} snapshot`);
        const diagnostic = id === 'W0' || id === 'W1' ? (diagnostics[id] = {warmupPlans: []}) : undefined;
        const w0 = evidence.snapshots.find(snapshot => snapshot.id === 'W0');
        await track(stage, async () => {
          evidence.snapshots.push(await capture(resources.client, args.out, id, smoke, diagnostic, w0?.physical.visibility.heap_pages));
        });
        if (id === 'W1' || id === modelLabel) {
          const stage = consistencyStage(id);
          await track(stage, async () => {
            evidence.checks![id] = await consistency(resources, messageCount, stage);
          });
        }
      },
      sends: () => track('W1 Sends', async () => {
        note('W1 real Sends');
        const lane = await startApp(resources, images, live.appPassword, !smoke);
        if (lane) save(join(args.out, 'w1-app-placement.json'), lane);
        const result = await sends(resources, images, args, bodyHash, sendIds);
        verifyApp(resources, images);
        verifyImage(resources.k6, images.k6);
        checkBodyHash(args.out, bodyHash);
        evidence.send = result.result;
        evidence.windows.W1 = result.window;
        messageCount += result.result.accepted;
        persist();
        await stopApp(resources);
        return result.result.sustained;
      }),
      model: () => track(modelLabel, async () => {
        note(`${modelLabel} workloads`);
        const {targets, ...plan} = await withSession(resources.client, db, false, `${modelLabel} planning`, planModel);
        save(join(args.out, 'w2-model-plan.json'), {...plan, targets,
          plannedPerSecond: smoke ? null : plan.planned.total / full.modelSeconds});
        assert.equal(plan.population, messageCount, 'W2 MODEL population does not match the base plus W1');
        let window;
        const result = await runModel(resources.client, targets, bodyPool, smoke, async work => {
          window = await monitor(resources.client, args, modelLabel, full.modelSeconds, work);
        }, timing => { evidence.modelTiming = timing; }, args.out);
        evidence.windows[modelLabel] = window;
        evidence.model = {...plan, ...result, plannedPerSecond: smoke ? null : plan.planned.total / full.modelSeconds};
      }),
      idle: () => track('W3 IDLE', async () => {
        note('W3 IDLE');
        evidence.windows['W3 IDLE'] = await monitor(resources.client, args, 'W3 IDLE', full.idleSeconds,
          smoke ? async () => {} : idle);
      }),
    });
    await track('Final identity', async () => {
      save(join(args.out, 'final-rls.json'), verifyRls(text => appSql(resources, text), {...appSessionSettings, jit: 'off'}));
      verifyProduct();
      evidence.final = identity(resources, images);
    });
  } catch (error) {
    evidence.errors.push(error instanceof SyntaxError ? 'Malformed Phase A data' :
      error instanceof Error ? error.message : 'Unknown Phase A error');
    console.error(`Phase A INVALID: ${evidence.errors.at(-1)}`);
    process.exitCode = 1;
  } finally {
    persist();
  }
}
