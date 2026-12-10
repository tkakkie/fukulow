// Run from the worktree root. The paired-run.ts entry point retains D's historical verdict.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';
import { costLabel, costReport } from './c-cost-report.ts';
import { costTrial, type CostTrial } from './c-cost-trial.ts';
import { restoreExtension, type CResults } from './c-extension.ts';
import { proveAcl, proveInitializer, switchState } from './c-evidence.ts';
import { cFixture, pointId } from './c-fixture.ts';
import { compareOracles, cOrder, scorePoint, type Arm, type CPair, type TrialMetrics } from './c-gates.ts';
import { cReadSources, cReadSql } from './c-read-sql.ts';
import { measureLifecycle } from './c-lifecycle.ts';
import { cOptions } from './c-options.ts';
import { planEstimate } from './c-plan-estimate.ts';
import { planLabel, planPoint, planReport, planSummaryTable } from './c-plan-report.ts';
import { planTrial, plansPerCell } from './c-plan-trial.ts';
import { cTrial } from './c-trial.ts';
import { Database, docker, image } from './database.ts';
import { grantsFile, resolveArm, sha256 } from './paired-arms.ts';
import { combined, inconclusive } from './paired-gates.ts';
import { hostFingerprint } from './paired-pins.ts';
import { fullReadRepetitions, lookSchedule, pairedEstimate, pilotPairs } from './paired-rules.ts';
import { senderBaselineMethod } from './sender-timing.ts';
import { mutation, org, revoke, sender } from './sql.ts';

const { args, cost, planOnly, rehearsal, points } = cOptions(process.argv.slice(2));
if (args.estimate) {
  console.log(JSON.stringify(planOnly ? { points, planOnlyEstimate: planEstimate(points) }
    : { points, lookSchedule, originalWorkloadEstimate: pairedEstimate(points,
      lookSchedule[0].cumulativePairs, fullReadRepetitions), lifecycleEstimateExcluded: true }, null, 2));
  process.exit(0);
}
const command = (name: string, ...argv: string[]) => execFileSync(name, argv, { encoding: 'utf8' }).trim();
const repo = realpathSync(command('git', 'rev-parse', '--show-toplevel'));
if (realpathSync(process.cwd()) !== repo) throw new Error('run from the worktree root');
const common = dirname(realpathSync(command('git', 'rev-parse', '--git-common-dir')));
const revision = args.revision ?? (rehearsal ? command('git', 'rev-parse', 'HEAD') : '');
const dirty = command('git', 'status', '--short');
const pinnedNode = readFileSync('.node-version', 'utf8').trim();
if (!rehearsal && (process.platform !== 'linux' || !/^[0-9a-f]{40}$/.test(revision) || dirty ||
    revision !== command('git', 'rev-parse', 'HEAD') || process.version !== `v${pinnedNode}`)) {
  throw new Error(`${cost ? 'cost diagnostic' : planOnly ? 'plan rehearsal' : 'formal C'} requires the registered clean HEAD SHA on Ubuntu with pinned Node`);
}
const available = () => {
  if ((rehearsal || planOnly || cost) && [repo, common].some(root => existsSync(join(root, 'runs/HOST-BUSY')))) {
    throw new Error(`HOST-BUSY is held; wait before the ${cost ? 'cost diagnostic' : planOnly ? 'plan rehearsal' : 'local rehearsal'}`);
  }
};
available();

const extension = args.extend ? restoreExtension(args.extend, args.points!) : undefined;
const look = rehearsal || planOnly || cost ? null : extension?.look ?? lookSchedule[0];
const repetitions = planOnly ? plansPerCell : rehearsal ? 3 : fullReadRepetitions;
const selected = extension?.selected ?? points.map(pointId);
if (!args.out) throw new Error('--out must name a fresh directory outside Git');
const out = resolve(args.out);
const outsideRepo = (path: string) => {
  if ([repo, common].some(root => path === root || path.startsWith(root + sep))) throw new Error('output must be outside Git');
};
outsideRepo(out);
mkdirSync(out, { recursive: true });
outsideRepo(realpathSync(out));
if (readdirSync(out).length) throw new Error('output directory must be empty');
const json = (object: unknown) => JSON.stringify(object, null, 2) + '\n';
const write = (file: string, bytes: string | Buffer) => writeFileSync(join(out, file), bytes);
const save = (file: string, object: unknown) => write(file, json(object));
const temp = mkdtempSync(join(tmpdir(), 'fukulow-1330c-source-'));
const db = new Database();
const label = cost ? costLabel : planOnly ? planLabel : rehearsal ? 'REHEARSAL / NOT EVIDENCE' : 'HYBRID C PAIRED MEASUREMENT';
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { interrupted = true; });
const check = () => {
  if (interrupted) throw new Error('interrupted at trial boundary');
  available();
};

const results: CResults = { complete: false, rehearsal, points, look, lookSchedule, readRepetitions: repetitions,
  selected, records: { ...extension?.source.records }, parent: extension?.parent };
const planRecords: Record<string, ReturnType<typeof planPoint>> = {};
const costTrials: Partial<Record<Arm, CostTrial>> = {};
const saveCost = (complete: boolean) => {
  if (cost) save('cost.json', costReport(cost.point, cost.index, revision, cost.capSeconds, costTrials, complete));
};
try {
  saveCost(false);
  if (planOnly) save('results.json', planReport(points, planRecords, false));
  const product = resolveArm(repo, revision, temp, cReadSources);
  const source = (file: string) => readFileSync(join(temp, 'server/src', file), 'utf8');
  const readSql = cReadSql(source);
  save('read-sql.json', readSql);
  const sourceFiles = readdirSync('load/unread-init').filter(f => /\.(ts|sql)$/.test(f) && !f.endsWith('.test.ts'))
    .map(f => `load/unread-init/${f}`).concat('load/compose.yml', 'deploy/db-roles.sql');
  const sourceHashes = Object.fromEntries(sourceFiles.map(f => [f, sha256(readFileSync(f))]));
  const roles = join(temp, 'db-roles.sql');
  writeFileSync(roles, readFileSync('deploy/db-roles.sql'));
  const host = hostFingerprint();
  const hostState = () => ({ uptime: command('uptime'), processes: command('ps', '-axo', 'pid,pcpu,comm'),
    disk: command('df', '-k', out), containers: docker('ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Status}}') });
  save('host-before.json', hostState());
  console.log(`${label} · ${out} · owned container ${db.name}`);
  db.start();
  await db.ready();
  db.migrate('c_base', join(temp, 'server/migrations'), join(temp, grantsFile), roles);
  save('acl.json', proveAcl(db, 'c_base'));
  const pins = {
    product, arms: { eager: product.commit, c: product.commit }, sourceHashes, node: process.version, pinnedNode,
    sqlx: command('sqlx', '--version'), image, imageID: docker('inspect', '--format', '{{.Image}}', db.name),
    postgres: db.sql('SELECT version();'), host,
    ...(cost ? { capSeconds: cost.capSeconds } : planOnly ? { plansPerCell } : { repetitions, senderBaselineMethod }),
    docker: JSON.parse(docker('info', '--format', '{"version":{{json .ServerVersion}},"cpus":{{json .NCPU}},"memory":{{json .MemTotal}}}')),
    readSqlHash: sha256(json(readSql)),
    fixtureHashes: Object.fromEntries(points.map(point => [pointId(point), sha256(cFixture(point))])),
    settings: JSON.parse(db.sql(`SELECT json_object_agg(name,setting) FROM pg_settings WHERE name IN
      ('shared_buffers','work_mem','jit','synchronous_commit','fsync','full_page_writes','max_connections','wal_level',
       'checkpoint_timeout','max_wal_size','autovacuum','wal_compression','wal_sync_method','track_counts','track_functions')`, 'c_base')),
    migrations: JSON.parse(db.sql(`SELECT json_agg(t) FROM
      (SELECT version,encode(checksum,'hex') checksum FROM _sqlx_migrations ORDER BY version)t`, 'c_base')),
  };
  if (extension && !isDeepStrictEqual(pins, extension.pins)) throw new Error('extension pins differ from the parent run');
  save('pins.json', pins);
  save('metadata.json', { label, dirty, start: new Date().toISOString(), parent: extension?.parent, points, selected, look });
  for (const old of extension?.inherited ?? []) {
    write(`${old.name}-pairs.json`, old.pairText);
    write(`${old.name}-paths.json`, old.pathText);
  }
  for (const [index, point] of points.entries()) {
    const id = pointId(point);
    if (!selected.includes(id)) continue;
    check();
    console.log(`Point ${index + 1}/${points.length} ${id}`);
    const seed = cFixture(point);
    write(`${id}-fixture.sql`, seed);
    save(`${id}-workload.json`, { mutation: point.operation === 'regrant' ? [revoke, mutation(point)] : [mutation(point)],
      ...(planOnly || cost ? { postAccessMessage: sender } : { sender }) });
    if (cost) {
      for (const arm of cOrder(cost.index, 0)) {
        check();
        const topicFile = (stage: string) => join(out, `${id}-${arm}-${stage}-topic-positions.jsonl.gz`);
        costTrials[arm] = await costTrial(db, point, seed, arm, readSql, cost.capSeconds, topicFile);
        saveCost(false);
      }
      continue;
    }
    if (planOnly) {
      const order = cOrder(index, 0);
      const trials = new Map<Arm, Awaited<ReturnType<typeof planTrial>>>();
      for (const arm of order) {
        check();
        const prefix = `${id}-${arm}`;
        const topicFile = (stage: string) => join(out, `${prefix}-${stage}-topic-positions.jsonl.gz`);
        const trial = await planTrial(db, point, seed, arm === 'c', readSql, topicFile, check);
        const { oracle: _oracle, ...evidence } = trial;
        write(`${prefix}-plans.json.gz`, gzipSync(json({ label, point, arm, ...evidence })));
        trials.set(arm, trial);
      }
      const eager = trials.get('eager')!;
      const c = trials.get('c')!;
      const record = planPoint(point, order, { eager, c });
      planRecords[id] = record;
      save('results.json', planReport(points, planRecords, false));
      if (record.oracleDifferences.length) {
        throw new Error(`${id} oracle differences: ${record.oracleDifferences.join(', ')}`);
      }
      continue;
    }
    for (const arm of ['eager', 'c'] as const) {
      const name = `c_seed_${arm}`;
      db.clone(name, 'c_base');
      db.sql(seed, name);
      if (arm === 'c') db.sql(`INSERT INTO public.unread_snapshot_enabled VALUES (${org});`, name);
      switchState(db, name, arm === 'c');
    }
    if (!extension) {
      const eager = await proveInitializer(db, 'c_path', 'c_seed_eager', point, false);
      const c = await proveInitializer(db, 'c_path', 'c_seed_c', point, true);
      save(`${id}-paths.json`, { eager, c });
    }
    const pairs = extension?.inherited.find(old => old.name === id)?.pairs ?? [];
    for (let repeat = pairs.length; repeat < (look?.cumulativePairs ?? pilotPairs); repeat++) {
      const order = cOrder(index, repeat);
      const trials = new Map<Arm, { metrics: TrialMetrics; oracle: Record<string, unknown> }>();
      for (const arm of order) {
        check();
        const prefix = `${id}-r${repeat + 1}-${arm}`;
        const topicFiles: Record<string, string> = {};
        const topicFile = (stage: string) => {
          const file = `${prefix}-${stage}-topic-positions.jsonl.gz`;
          topicFiles[stage] = file;
          return join(out, file);
        };
        const enabled = arm === 'c';
        const seed = `c_seed_${arm}`;
        const trial = await cTrial(db, seed, point, enabled, readSql, repetitions, topicFile);
        const lifecycle = point.lifecycle ? await measureLifecycle(db, seed, point, enabled, readSql, topicFile('lifecycle-marked')) : undefined;
        const metrics: TrialMetrics = {
          roles: trial.roles, state: trial.state, baselineState: trial.baselineState, route: trial.route, holdMs: trial.holdMs,
          writerWal: trial.writerWal, accessRows: trial.accessRows, latencyMs: trial.access.latencyMs,
          senderMs: trial.access.senderMs, senderBaselineMs: trial.senderBaselineMs, multiChannelSenders: trial.multiChannelSenders,
          multiWriterWal: trial.multi.writerEvidence.writerWal.bytes,
          multiSwitches: [trial.multi.writerSwitch, trial.multi.baselineSwitch],
          reads: trial.reads.map(({ plans: _plans, ...r }) => r),
          lifecycle: lifecycle && {
            roles: lifecycle.roles, state: lifecycle.state, route: lifecycle.route, issues: lifecycle.issues, totals: lifecycle.totals,
            markMs: lifecycle.marks.result.commitMs, markWal: lifecycle.marks.writerWal.bytes,
            probes: lifecycle.gc.steps.flatMap(({ result }) => 'probes' in result && result.probes ? [{
              reader: result.probes.read.latencyMs, sender: result.probes.send.latencyMs, marker: result.probes.mark.latencyMs,
              flags: result.probes.flags, concurrent: result.probes.concurrent,
            }] : []),
          },
        };
        const oracle = { ...trial.oracle, ...(lifecycle && { lifecycle: lifecycle.oracle }) };
        write(`${prefix}.json.gz`, gzipSync(json({ point, label, arm, repeat, order, topicFiles, trial, lifecycle })));
        trials.set(arm, { metrics, oracle });
      }
      const eager = trials.get('eager')!;
      const c = trials.get('c')!;
      pairs.push({ repeat, order, eager: eager.metrics, c: c.metrics, differences: compareOracles(point, eager.oracle, c.oracle) });
      save(`${id}-pairs.json`, pairs);
    }
    results.records[id] = { score: scorePoint(point, index, pairs, look, repetitions),
      pairHash: sha256(json(pairs)), pathHash: sha256(readFileSync(join(out, `${id}-paths.json`))) };
    save('results.json', results);
    for (const arm of ['eager', 'c']) db.drop(`c_seed_${arm}`);
  }
  check();
  if (cost) {
    save('host-after.json', hostState());
    saveCost(true);
    console.log(`${label} · ${join(out, 'cost.json')}`);
  } else if (planOnly) {
    const report = planReport(points, planRecords, true);
    save('host-after.json', hostState());
    save('results.json', report);
    console.log(`${label} · ${join(out, 'results.json')}\n${planSummaryTable(points, report.summary)}`);
  } else {
    const scores = Object.values(results.records).map(r => r.score);
    const rustGate = inconclusive('requires separately pinned green Rust race, denial, migration, conversion and restore evidence');
    const verdict = combined([...scores.map(p => ({ verdict: p.verdict, reason: pointId(p.point) })), rustGate]);
    const rehearsalGate = rehearsal ? combined(scores.map(s => ({ verdict: s.rehearsal, reason: pointId(s.point) }))) : undefined;
    save('host-after.json', hostState());
    save('results.json', { ...results, complete: true, verdict, rustGate, rehearsalGate });
    console.log(`${label} · ${rehearsalGate ?? verdict} · ${join(out, 'results.json')}`);
    if (verdict === 'fail' || rehearsal && rehearsalGate !== 'pass') process.exitCode = 1;
  }
} catch (error) {
  save('failure.json', { label, error: String(error) });
  throw error;
} finally {
  try { db.cleanup(); } finally { rmSync(temp, { recursive: true, force: true }); }
}
