import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { image } from '../../diag-621/w1-fixture/docker.ts';
import { restoredRowCounts, withWalFixture, type Fixture } from '../../diag-621/wal/wal-fixture.ts';
import { walInputs } from '../../diag-621/wal/wal-inputs.ts';
import { validateW1Case } from '../../diag-621/wal/wal-w1.ts';
import { assertDockerHeadroom, assertNewOutput, freeBytes } from '../../harness-core/host.ts';
import { harnessHashes } from '../../harness-core/provenance.ts';
import { modeOf, stages } from '../../harness-core/stages.ts';
import { createChildRunner } from '../../slice5/child.ts';
import { verifyContainer } from '../../slice5/ubuntu-placement.ts';
import { boundedCommand, command, docker } from '../bench.ts';
import type { Fixture as ColdFixture } from '../d3r-diag/fixture.ts';
import { cacheController, dropCachesArgv, localDocker } from '../d3r-diag/host.ts';
import { callerLock, checkIdle, hostPlacement } from '../d3r-leak/host.ts';
import { productionPath } from '../d3r/path.ts';
import { org } from '../seed.ts';
import { batches, checkContract, classification, classes, clients, diskGiB, forcedTailBytes, gib, histories,
  limits, primary, scopes, w1, walCells } from './config.ts';
import { exactIds, exactness } from './exactness.ts';
import { growHistory, install, scopesFrom, sealHistory, smokeFixture, verifyInlineCap } from './fixture.ts';
import { judge, type RunData } from './judge.ts';
import { diagnoseCancellation, PageTimeout, verifyBlockPlan } from './search.ts';
import { measureWal } from './wal.ts';
import { cellId, timeWorkload, verifyWorkload, windowId, type Proof } from './workload.ts';

const directory = 'load/search-engines/block-filter';
const pinnedNode = 'v26.13.1';

function commandLine(args: string[]) {
  const { values } = parseArgs({ args, options: {
    check: { type: 'boolean' }, smoke: { type: 'boolean' }, rehearsal: { type: 'boolean' }, run: { type: 'boolean' },
    fixture: { type: 'string' }, out: { type: 'string' },
  } });
  if (values.check) {
    assert.ok(Object.entries(values).every(([key, value]) => key === 'check' || !value), '--check stands alone');
    return { mode: 'check' } as const;
  }
  const mode = modeOf({ smoke: values.smoke, rehearsal: values.rehearsal, recorded: values.run });
  assert.ok(values.out !== undefined && values.out.trim(), '--out NEW_DIR is required');
  assert.equal(Boolean(values.fixture?.trim()), mode !== 'smoke', 'Only full stages require --fixture W1_DIR');
  return { mode, out: resolve(values.out), fixture: values.fixture };
}

async function main() {
  const options = commandLine(process.argv.slice(2));
  checkContract();
  const plan = { classification, evidence: false, primary, image, fixture: w1, histories, scopes, classes,
    clients, batches, limits, diskGiB, forcedTailBytes };
  if (options.mode === 'check') {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  const { mode, out } = options;
  const smoke = mode === 'smoke';
  const recorded = mode === 'recorded';
  const launch = smoke ? undefined : callerLock();
  assert.equal(process.version, pinnedNode, 'Use the pinned load Node version');
  const cpus = smoke ? undefined : hostPlacement();
  if (launch) {
    localDocker();
    checkIdle([], [process.ppid]);
  }
  const tree = command('git', ['rev-parse', '--show-toplevel']);
  assert.ok(relative(tree, out).startsWith('../'), 'Write artifacts outside the worktree');
  assertNewOutput(out);
  assert.ok(freeBytes(command('df', ['-Pk', dirname(out)])) >= diskGiB.hostOutput * gib, 'Output disk is low');
  assertDockerHeadroom(image, (smoke ? diskGiB.smokeDocker : diskGiB.fullDocker) * gib);
  mkdirSync(out);
  const runId = randomUUID();
  const stage = stages(out, mode, runId, { includeStage: true });
  const data: RunData = { exact: [], verified: [], windows: [], wal: [], cancelledChecks: [] };
  const save = (file: string, value: unknown) => writeFileSync(join(out, file), JSON.stringify(value, null, 2) + '\n');
  const log = (file: string, value: unknown) => appendFileSync(join(out, file), JSON.stringify(value) + '\n');
  const controller = new AbortController();
  const children = createChildRunner({ spawn, docker, setTimeout, clearTimeout });
  const checkActive = () => {
    controller.signal.throwIfAborted();
    children.check();
    if (launch) assert.equal(callerLock().session, launch.session, 'Launcher HOST-BUSY changed');
  };
  let container: string | undefined;
  const interrupt = (signal: NodeJS.Signals) => {
    const error = new Error('Interrupted by ' + signal);
    controller.abort(error);
    children.stop(error.message);
    if (container) {
      try { boundedCommand('docker', ['rm', '-f', container], 10_000); } catch { /* final cleanup checks ownership */ }
    }
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);

  const host = (fixture?: Fixture) => {
    checkActive();
    if (!launch) return;
    hostPlacement();
    checkIdle(fixture ? [fixture.container] : [], [process.ppid]);
    if (fixture) {
      assert.equal(fixture.owner(`SELECT count(*) FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND pid <> pg_backend_pid();`), '0', 'Other PostgreSQL clients active');
      verifyContainer(fixture.container, 'server', fact => log('placement.jsonl', fact));
    }
  };
  let complete = false;
  try {
    const paths = readdirSync(new URL('./', import.meta.url)).filter(file => /\.(ts|sql|json)$/.test(file))
      .map(file => directory + '/' + file);
    paths.push('load/diag-621/wal/wal-fixture.ts', 'load/diag-621/wal/wal-inputs.ts',
      'load/diag-621/w1-fixture/docker.ts', 'load/diag-621/w1-fixture/build.ts', 'load/search-engines/d3r-diag/host.ts',
      'load/search-engines/d3r-diag/psql.ts', 'load/sql-probes/515-send/config.ts', 'load/slice5/config.ts');
    save('provenance.json', { ...plan, runId, mode, launchSession: launch?.session, cpus,
      node: process.version, commit: command('git', ['rev-parse', 'HEAD']),
      dirty: command('git', ['status', '--porcelain']) !== '', hashes: harnessHashes(paths, tree),
      production: productionPath().hashes });
    stage.enter('fixture');
    const input = options.fixture ? (await walInputs({ breakdown: true, withoutMaintenance: true,
      w1Fixture: options.fixture, rebuildFixture: undefined, rebuildOnly: false, dryRun: false })).w1 : undefined;
    if (input) {
      assert.equal(input.dump.identity.sha256, w1.sha256, 'Unexpected W1 fixture SHA-256');
      host();
      // Check NOPASSWD for the exact command on the idle host before restoring.
      boundedCommand('sudo', dropCachesArgv, 60_000);
      save('input.json', { dump: input.dump.identity, case: input.caseFile });
    }
    checkActive();
    const exercise = async (fixture: Fixture) => {
      container = fixture.container;
      host(fixture);
      const rows = await restoredRowCounts(fixture.psql);
      if (!smoke) assert.deepEqual(rows, { messages: w1.messages, messageSearchTerms: w1.messageSearchTerms });
      else assert.deepEqual(rows.messages, 551);
      const database = await install(fixture);
      save('database.json', { ...database, rows });
      await fixture.psql('VACUUM (ANALYZE) public.messages;', 'VACUUM (ANALYZE) public.message_search_terms;');
      const channels = await scopesFrom(fixture);
      if (smoke) save('filter-cap.json', await verifyInlineCap(fixture, channels[0]));
      if (input) {
        const original = validateW1Case(JSON.parse(input.caseJson));
        assert.equal(original.organization, org(1));
        assert.deepEqual(original.channels.toSorted(), channels.toSorted(), 'W1 scope does not match case.json');
      }
      const target = { container, database: fixture.db, organization: org(1), owner: 'fukulow' };
      // The shared cache helper only uses the connection fields of its d3r fixture.
      const cache = launch ? cacheController(target as ColdFixture, launch.session) : undefined;
      const cold = async (): Promise<Proof> => {
        host(fixture);
        let proof: Proof = { restarted: false, dropped: false };
        if (cache) {
          await cache.cold(false, result => { proof = result; });
        } else {
          const before = fixture.owner('SELECT pg_postmaster_start_time();');
          docker('restart', fixture.container);
          boundedCommand('docker', ['exec', fixture.container, 'sh', '-ec',
            'until pg_isready -q; do sleep 1; done'], 30_000);
          const postmaster = fixture.owner('SELECT pg_postmaster_start_time();');
          assert.notEqual(postmaster, before);
          proof = { restarted: true, dropped: false, postmaster };
        }
        if (launch) verifyContainer(fixture.container, 'server', fact => log('placement.jsonl', fact));
        return proof;
      };
      stage.done('fixture');
      try {
        for (const history of histories) {
          stage.enter('history-' + history);
          host(fixture);
          if (history === 10) await growHistory(fixture, rows.messages, checkActive);
          const stats = await sealHistory(fixture);
          const bytes = Number(await fixture.psql('SELECT pg_database_size(current_database());'));
          log('history.jsonl', { history, expectedMessages: rows.messages * history, bytes, ...stats });
          log('block-plans.jsonl', { history, ...await verifyBlockPlan(target, channels[0]) });
          stage.startSampling();
          const verified = await verifyWorkload(target, history, channels, smoke, item => {
            data.verified.push(item);
            log('oracle.jsonl', item);
          }, checkActive, async query => log('cancelled-plans.jsonl', { history, query,
            ...await diagnoseCancellation(target, query) }));
          if (!smoke) assert.ok(verified.every(item => item.classified), 'A query class failed its preregistered census');
          const selected = recorded ? verified : verified.filter(item => item.scope === 224 && item.name === 'common');
          const record = (item: RunData['windows'][number]) => {
            data.windows.push(item);
            log('timing.jsonl', item);
          };
          await timeWorkload(target, selected, recorded ? batches : 1, cold, checkActive, record, 'block');
          if (history === 1) await timeWorkload(target, selected, recorded ? batches : 1, cold, checkActive, record, 'production');
          for (const { query, ...cell } of selected) {
            const cancelledWindows = data.windows.filter(w => w.engine === 'block' && cellId(w) === cellId(cell) &&
              [...w.primer, ...w.batches.flatMap(batch => batch.samples)].some(s => s.status === 'cancelled'));
            if (!cancelledWindows.length) continue;
            checkActive();
            log('cancelled-plans.jsonl', { history, query, windows: cancelledWindows.map(windowId),
              ...await diagnoseCancellation(target, query) });
          }
          stage.done('history-' + history);
        }
      } finally {
        cache?.restore();
      }
      stage.enter('bounded exactness');
      data.exact = await exactness(fixture, target, async (t, query) => log('cancelled-plans.jsonl',
        { stage: 'bounded exactness', organization: t.organization, query, ...await diagnoseCancellation(t, query) }));
      save('exactness.json', data.exact);
      assert.deepEqual(data.exact.map(check => check.id).toSorted(), exactIds.toSorted());
      stage.done('bounded exactness');

      stage.enter('wal');
      for (const cell of walCells) {
        host(fixture);
        const wal = await measureWal(fixture, cell, smoke, checkActive);
        data.wal.push(wal);
        log('wal.jsonl', wal);
      }
      stage.done('wal');
    };
    if (input) {
      const installed = docker('image', 'inspect', '--format', '{{.Id}}', image);
      assert.match(installed, /^sha256:[a-f0-9]{64}$/);
      await withWalFixture({ dump: input.dump, image: installed, checkActive, run: children.run,
        verify: (name, role) => verifyContainer(name, role, fact => log('placement.jsonl', fact)) }, exercise,
      ['postgres', '-c', 'jit=off', '-c', 'max_wal_size=8GB', '-c', 'shared_buffers=128MB']);
    } else {
      await smokeFixture(controller.signal, exercise);
    }
    container = undefined;
    host();
    stage.done('cleanup');
    complete = true;
  } catch (error) {
    if (error instanceof PageTimeout) data.cancelledChecks.push(stage.stage);
    throw error;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    const result = judge(data, complete, recorded);
    const cancelled = data.windows.some(w => w.engine === 'block' &&
      [...w.primer, ...w.batches.flatMap(b => b.samples)].some(s => s.status === 'cancelled'));
    const failed = !complete || result.invalid.length > 0 || (recorded ? result.verdict === 'ABANDON'
      : cancelled || data.exact.some(check => !check.passed) || data.verified.some(item => !item.passed));
    stage.finish(() => save('summary.json', result), { failed, invalidEvidence: true,
      interrupted: controller.signal.aborted, checks: [{ name: classification, passed: !failed, detail: result.verdict }] });
    console.log(classification + ' ' + result.verdict);
    if (failed) process.exitCode = controller.signal.aborted ? 130 : 1;
  }
}

if (import.meta.main) {
  try { await main(); } catch (error) {
    console.error(error);
    process.exitCode ||= 1;
  }
}
