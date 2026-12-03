/**
 * #1330 DB-only paired harness. Run from the worktree root with repo-pinned
 * Node, Docker access and sqlx CLI supporting --no-dotenv (validated on 0.9.0).
 * Planning: node load/unread-init/paired-run.ts --estimate
 * Diagnostic: node load/unread-init/paired-run.ts --pilot --eager EAGER_SHA --candidate D_SHA --out /tmp/1330-pilot
 * Ubuntu, idle and after pre-registration/go (no sudo):
 *   node load/unread-init/paired-run.ts --full --eager EAGER_SHA --candidate D_SHA --out /tmp/1330-formal
 * --repeats N sets the number of fresh pairs for a pre-registered full run.
 * #135 hold uses the zero-tolerance no-regression gate at every point. A
 * positive lower bound fails, a nonpositive upper bound passes, and a bound
 * that allows an increase leaves the gate inconclusive. Pre-register any
 * extension of the repeat count.
 * Check the separate-transaction race in the candidate's Rust integration
 * test named in the summary. The SQL harness leaves that gate inconclusive.
 * Keep results outside Git. Check uptime, processes, Docker activity and free
 * space on both the Docker volume and output filesystem before launch.
 * SIGINT/SIGTERM stop at the next trial boundary. On hard kill, remove only
 * the printed container with docker rm -fv. Pilot timings are not evidence.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { Database, docker, image } from './database.ts';
import { measure, senderBaselineMethod } from './measure.ts';
import { matrix, oracleDigest } from './model.ts';
import { arms, grantsFile, pinnedReads, resolveArm, sha256, visibilityFile } from './paired-arms.ts';
import { evaluatePoint, evaluateRun, separateTransactionRace, type Trial, type TrialPair } from './paired-gates.ts';
import { armOrder, channels, fullMembers, fullReadRepetitions, fullTopics, initialRepeats, oracleDifferences, pairedEstimate } from './paired-rules.ts';
import { pairedSummary } from './paired-summary.ts';
import { queries, stages } from './reads.ts';
import { fixture } from './sql.ts';

const { values: args } = parseArgs({ options: {
  full: { type: 'boolean' }, pilot: { type: 'boolean' }, estimate: { type: 'boolean' },
  eager: { type: 'string' }, candidate: { type: 'string' }, out: { type: 'string' }, repeats: { type: 'string' },
} });
const fullPoints = matrix(fullTopics, fullMembers);
const pilot = args.pilot === true;
if (args.full && pilot) throw new Error('choose --pilot or --full');
if (!args.estimate && !args.full && !pilot) throw new Error('choose --pilot, --full or --estimate');
if (pilot && args.repeats !== undefined) throw new Error('pilot uses two pairs at the smallest sizes');
const fullRepeats = Number(args.repeats ?? initialRepeats);
if (!Number.isSafeInteger(fullRepeats) || fullRepeats < initialRepeats || fullRepeats > 100) throw new Error('full repeats must be 5–100');
const planning = pairedEstimate(fullPoints, fullRepeats, fullReadRepetitions);
console.log(JSON.stringify({ fullPlanningEstimate: planning, points: fullPoints.length, repeats: fullRepeats,
  channels, readRepetitions: fullReadRepetitions }));
if (args.estimate) process.exit(0);
if (!args.eager || !args.candidate) throw new Error('--eager and --candidate revisions are required');

const command = (name: string, ...argv: string[]) => execFileSync(name, argv, { encoding: 'utf8' }).trim();
const repo = realpathSync(command('git', 'rev-parse', '--show-toplevel'));
if (realpathSync(process.cwd()) !== repo) throw new Error('run from the worktree root');
const outsideRepo = (path: string) => {
  if (path === repo || path.startsWith(repo + sep)) throw new Error('output must be outside the repository');
};
const out = args.out ? resolve(args.out) : mkdtempSync(join(tmpdir(), 'fukulow-1330-'));
outsideRepo(out);
mkdirSync(out, { recursive: true });
outsideRepo(realpathSync(out));
if (readdirSync(out).length) throw new Error('output directory must be empty');
const save = (file: string, data: unknown) => writeFileSync(join(out, file), JSON.stringify(data, null, 2) + '\n');
const compress = (file: string, value: unknown) => {
  const { text, ...digest } = oracleDigest(value);
  writeFileSync(join(out, file), gzipSync(text));
  return { file, ...digest };
};
const points = pilot ? matrix([fullTopics[0]], [fullMembers[0]]) : fullPoints;
const repeats = pilot ? 2 : fullRepeats;
const readRepetitions = pilot ? 3 : fullReadRepetitions;
const label = pilot ? 'DIAGNOSTIC / NOT EVIDENCE' : 'PAIRED MEASUREMENT';
const pointResults: ReturnType<typeof evaluatePoint>[] = [];
const result = { label, pilot, complete: false, points, repeats, readRepetitions, channels, planning, separateTransactionRace, pointResults };
const started = Date.now();
const db = new Database();
const temp = mkdtempSync(join(tmpdir(), 'fukulow-1330-revisions-'));
let interrupted = false;
process.on('SIGINT', () => { interrupted = true; });
process.on('SIGTERM', () => { interrupted = true; });
const check = () => { if (interrupted) throw new Error('interrupted'); };

try {
  const armPins = {
    eager: resolveArm(repo, args.eager, join(temp, 'eager')),
    d: resolveArm(repo, args.candidate, join(temp, 'd')),
  };
  if (armPins.eager.commit === armPins.d.commit) throw new Error('choose distinct arm commits');
  if (armPins.eager.files[visibilityFile] !== armPins.d.files[visibilityFile]) {
    throw new Error('ordinary-Channel visibility changed, review the projection SQL extraction');
  }
  const reads = { eager: pinnedReads(join(temp, 'eager')), d: pinnedReads(join(temp, 'd')) };
  for (const query of queries) {
    if (reads.eager[query] !== reads.d[query]) throw new Error(`read SQL differs between arms: ${query}`);
  }
  save('read-sql.json', reads);
  const sourceFiles = readdirSync('load/unread-init').filter(n => /\.(ts|sql)$/.test(n) && !n.endsWith('.test.ts') && n !== 'lazy.sql' && n !== 'run.ts')
    .map(name => `load/unread-init/${name}`).concat('load/compose.yml');
  const sourceHashes = Object.fromEntries(sourceFiles.map(file => [file, sha256(readFileSync(file))]));
  const roles = readFileSync('deploy/db-roles.sql');
  const rolesFile = join(temp, 'db-roles.sql');
  writeFileSync(rolesFile, roles);
  sourceHashes['deploy/db-roles.sql'] = sha256(roles);
  console.log(`${label} · artifacts ${out} · owned container ${db.name}`);
  const host = { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model,
    cpus: cpus().length, memory: totalmem(), uptime: command('uptime'), processes: command('ps', '-axo', 'pid,pcpu,comm') };
  db.start();
  await db.ready();
  const postgres = db.sql('SELECT version();');
  const settings = JSON.parse(db.sql(`SELECT json_object_agg(name,setting) FROM pg_settings WHERE name IN
    ('shared_buffers','work_mem','jit','synchronous_commit','fsync','full_page_writes','max_connections','wal_level',
     'checkpoint_timeout','max_wal_size','autovacuum','wal_compression','wal_sync_method','track_counts')`));
  const metadata = {
    label, startedAt: new Date(started).toISOString(), harnessCommit: command('git', 'rev-parse', 'HEAD'),
    dirty: command('git', 'status', '--short'), armPins, sourceHashes, senderBaselineMethod, node: process.version,
    pinnedNode: readFileSync('.node-version', 'utf8').trim(), sqlx: command('sqlx', '--version'),
    readSqlHash: sha256(readFileSync(join(out, 'read-sql.json'))), host, image,
    imageID: docker('inspect', '--format', '{{.Image}}', db.name),
    docker: JSON.parse(docker('info', '--format', '{"version":{{json .ServerVersion}},"cpus":{{json .NCPU}},"memory":{{json .MemTotal}}}')),
    containerStats: docker('stats', '--no-stream', '--format', '{{json .}}'),
    competingContainers: docker('ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Status}}'), postgres, settings,
    sqlxMigrations: {} as Record<string, unknown>,
  };
  save('metadata.json', metadata);
  for (const arm of arms) {
    const tree = join(temp, arm);
    db.migrate(`base_${arm}`, join(tree, 'server/migrations'), join(tree, grantsFile), rolesFile);
    metadata.sqlxMigrations[arm] = JSON.parse(db.sql(`SELECT json_agg(t) FROM
      (SELECT version,encode(checksum,'hex') checksum FROM _sqlx_migrations ORDER BY version)t`, `base_${arm}`));
  }
  save('metadata.json', metadata);
  for (const [index, point] of points.entries()) {
    check();
    const name = `${index + 1}-${point.operation}-t${point.topics}-m${point.members}`;
    console.log(`Point ${index + 1}/${points.length} ${name}`);
    const seed = fixture(point, channels);
    for (const arm of arms) {
      db.clone(`seed_${arm}`, `base_${arm}`);
      db.sql(seed, `seed_${arm}`);
    }
    const pairs: TrialPair[] = [];
    for (let repeat = 0; repeat < repeats; repeat++) {
      const order = armOrder(index, repeat);
      const trials = new Map<typeof arms[number], { sample: Trial; oracle: Record<string, unknown> }>();
      for (const arm of order) {
        check();
        db.clone('trial', `seed_${arm}`);
        try {
          const prefix = `${name}-r${repeat + 1}-${arm}`;
          const topicPositionFiles = Object.fromEntries(stages.map(stage => [stage, `${prefix}-${stage}-topic-positions.jsonl.gz`]));
          const { sample, oracle, lockSamples, readPlans, writerWal, holdMs, readSession, ...raw } =
            await measure(db, 'trial', point, arm, repeat, { sql: reads[arm], repetitions: readRepetitions,
              topicPositionPath: stage => join(out, topicPositionFiles[stage]) });
          if (!writerWal || !holdMs || !readSession) throw new Error('missing paired trial evidence');
          const flags: Trial['flags'] = {};
          for (const plan of readPlans) {
            const key = `${plan.stage}/${plan.query}/${plan.mode}`;
            const cell = flags[key] ??= [];
            for (const flag of plan.flags ?? []) {
              if (!cell.some(old => old.kind === flag.kind && old.node === flag.node && old.detail === flag.detail)) cell.push(flag);
            }
          }
          const insertedRows = Object.values(raw.deltas).reduce((sum, table) => sum + table.insert, 0);
          const trial = { ...sample, variant: arm, insertedRows, writerWal, holdMs, flags, readSession };
          save(`${prefix}.json`, { label, order, ...raw, sample: trial,
            oracle: compress(`${prefix}-oracle.json.gz`, oracle),
            topicPositionFiles,
            locks: compress(`${prefix}-locks.json.gz`, lockSamples),
            readPlans: compress(`${prefix}-read-plans.json.gz`, readPlans) });
          trials.set(arm, { sample: trial, oracle });
        } finally {
          db.drop('trial');
        }
      }
      const a = trials.get('eager'), b = trials.get('d');
      if (!a || !b) throw new Error('missing paired trial');
      const differences = oracleDifferences(a.oracle, b.oracle);
      pairs.push({ repeat, eager: a.sample, d: b.sample, oracleDifferences: differences });
      save(`${name}-pairs.json`, pairs);
    }
    pointResults.push(evaluatePoint(point, pairs, pilot, readRepetitions));
    save('results.json', result);
    for (const arm of arms) db.drop(`seed_${arm}`);
  }
  check();
  const verdict = evaluateRun(pointResults);
  const elapsedSeconds = (Date.now() - started) / 1000;
  writeFileSync(join(out, 'summary.md'), pairedSummary(pointResults, pilot, verdict, elapsedSeconds));
  save('results.json', { ...result, complete: true, elapsedSeconds, verdict });
  console.log(`${label} · ${verdict} · ${elapsedSeconds.toFixed(1)} s · ${join(out, 'summary.md')}`);
  if (verdict === 'fail') process.exitCode = 1;
} catch (error) {
  save('failure.json', { label, error: String(error), elapsedSeconds: (Date.now() - started) / 1000 });
  throw error;
} finally {
  try { db.cleanup(); } finally { rmSync(temp, { recursive: true, force: true }); }
}
