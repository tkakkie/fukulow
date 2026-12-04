/**
 * #1330 DB-only paired harness. Run from the worktree root with repo-pinned
 * Node, Docker access and sqlx CLI supporting --no-dotenv (validated on 0.9.0).
 * Planning: node load/unread-init/paired-run.ts --estimate
 * Diagnostic: node load/unread-init/paired-run.ts --pilot --out /tmp/1330-pilot
 * Ubuntu rehearsal after pre-registration: node load/unread-init/paired-run.ts --rehearsal --out /tmp/1330-rehearsal
 * Ubuntu, idle and after pre-registration/go (no sudo):
 *   node load/unread-init/paired-run.ts --full --out /tmp/1330-formal
 *   node load/unread-init/paired-run.ts --extend /tmp/1330-formal --points POINT[,POINT...] --out /tmp/1330-extension
 * Full runs start at look 1. An extension inherits the revisions and read
 * repetitions, advances selected inconclusive points to the next frozen
 * look, and requires matching pins. Only full runs can be extended. A later
 * extension can select only points from its parent's extension selection.
 * Preserve each parent directory for raw evidence.
 * #135 hold and the multi-Channel maxima use zero-tolerance gates. A
 * positive lower bound fails, a nonpositive upper bound passes, and a bound
 * that allows an increase leaves the gate inconclusive.
 * Check the separate-transaction race in the candidate's Rust integration
 * test named in the summary. The SQL harness leaves that gate inconclusive.
 * Keep results outside Git. Check uptime, processes, Docker activity and free
 * space on both the Docker volume and output filesystem before launch.
 * SIGINT/SIGTERM stop at the next trial boundary. On hard kill, remove only
 * the printed container with docker rm -fv. Pilot timings are not evidence.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { Database, docker, image } from './database.ts';
import { requirePointFrontier } from './frontier-evidence.ts';
import { measure } from './measure.ts';
import { measureWriterFrontier } from './measure-access.ts';
import { matrix, oracleDigest } from './model.ts';
import { measureMultiChannel } from './multi-channel.ts';
import { arms, grantsFile, pinnedReads, resolveArm, sha256, visibilityFile } from './paired-arms.ts';
import { loadExtension, pointJob, pointName, updatePoint, type PairedResults } from './paired-extension.ts';
import { evaluateRun, separateTransactionRace, type Trial } from './paired-gates.ts';
import { hostFingerprint, pairedArmCommits, verifyRunPins, type DatabasePins, type LocalPins, type RunPins } from './paired-pins.ts';
import { channels, fullMembers, fullReadRepetitions, fullTopics, lookSchedule, oracleDifferences, pairedEstimate } from './paired-rules.ts';
import { pairedLimitations, pairedSummary } from './paired-summary.ts';
import { queries, stages } from './reads.ts';
import { senderBaselineMethod } from './sender-timing.ts';
import { fixture } from './sql.ts';

const { values: args } = parseArgs({ options: {
  full: { type: 'boolean' }, pilot: { type: 'boolean' }, rehearsal: { type: 'boolean' }, estimate: { type: 'boolean' },
  eager: { type: 'string' }, candidate: { type: 'string' }, out: { type: 'string' },
  extend: { type: 'string' }, points: { type: 'string' },
} });
const fullPoints = matrix(fullTopics, fullMembers);
if ([args.full, args.pilot, args.rehearsal, args.estimate, args.extend !== undefined].filter(Boolean).length !== 1) {
  throw new Error('choose --pilot, --rehearsal, --full, --estimate or --extend');
}
if (args.extend !== undefined && (!args.extend || !args.points)) {
  throw new Error('--extend requires a source directory and --points');
}
if (args.extend === undefined && args.points !== undefined) throw new Error('--points requires --extend');
const extension = args.extend && args.points ? loadExtension(args.extend, args.points) : undefined;
const initialLook = lookSchedule[0];
const planning = extension
  ? pairedEstimate(extension.jobs.map(job => job.point), extension.link.repeats, extension.source.readRepetitions, false)
  : pairedEstimate(fullPoints, initialLook.cumulativePairs, fullReadRepetitions);
console.log(JSON.stringify(extension ? { extensionPlanningEstimate: planning, points: extension.jobs.length, repeats: extension.link.repeats,
  look: extension.link.look, channels, readRepetitions: extension.source.readRepetitions }
  : { fullPlanningEstimate: planning, points: fullPoints.length, look: initialLook, lookSchedule, channels, readRepetitions: fullReadRepetitions }));
if (args.estimate) process.exit(0);
const originalPins = extension
  ? JSON.parse(readFileSync(join(extension.link.from, 'metadata.json'), 'utf8')) as RunPins & Pick<PairedResults, 'extension'>
  : undefined;
if (extension && !isDeepStrictEqual(originalPins?.extension, extension.source.extension)) {
  throw new Error('extension link mismatch between metadata.json and results.json');
}
const eagerRef = args.eager ?? originalPins?.armPins?.eager?.commit ?? pairedArmCommits.eager;
const dRef = args.candidate ?? originalPins?.armPins?.d?.commit ?? pairedArmCommits.d;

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
const pilot = args.pilot === true || args.rehearsal === true;
const points = extension?.source.points ?? (pilot ? matrix([fullTopics[0]], [fullMembers[0]]) : fullPoints);
const look = pilot ? null : extension?.link.look ?? initialLook;
const readRepetitions = extension?.source.readRepetitions ?? (pilot ? 3 : fullReadRepetitions);
const jobs = extension?.jobs ?? points.map((point, index) => pointJob(point, index, look));
const label = args.rehearsal ? 'REHEARSAL / NOT EVIDENCE' : pilot ? 'DIAGNOSTIC / NOT EVIDENCE' : 'PAIRED MEASUREMENT';
const pointResults = [...(extension?.source.pointResults ?? [])];
const result = { label, pilot, complete: false, points, look, lookSchedule, readRepetitions, channels, planning, separateTransactionRace,
  pointResults, limitations: pairedLimitations, extension: extension?.link } satisfies PairedResults & Record<string, unknown>;
const started = Date.now();
const db = new Database();
const temp = mkdtempSync(join(tmpdir(), 'fukulow-1330-revisions-'));
let interrupted = false;
process.on('SIGINT', () => { interrupted = true; });
process.on('SIGTERM', () => { interrupted = true; });
const check = () => { if (interrupted) throw new Error('interrupted'); };

try {
  const armPins = {
    eager: resolveArm(repo, eagerRef, join(temp, 'eager')),
    d: resolveArm(repo, dRef, join(temp, 'd')),
  };
  if (!args.pilot && arms.some(arm => armPins[arm].commit !== pairedArmCommits[arm])) {
    throw new Error('rehearsal and formal runs require the pre-registered arm commits');
  }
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
  const localPins: LocalPins = { harnessCommit: command('git', 'rev-parse', 'HEAD'), armPins, sourceHashes,
    senderBaselineMethod, node: process.version,
    pinnedNode: readFileSync('.node-version', 'utf8').trim(), sqlx: command('sqlx', '--version'),
    readSqlHash: sha256(readFileSync(join(out, 'read-sql.json'))), hostFingerprint: hostFingerprint(), image, readRepetitions };
  if (originalPins) verifyRunPins(originalPins, localPins);
  console.log(`${label} · artifacts ${out} · owned container ${db.name}`);
  const host = { ...localPins.hostFingerprint, uptime: command('uptime'), processes: command('ps', '-axo', 'pid,pcpu,comm') };
  db.start();
  await db.ready();
  const postgres = db.sql('SELECT version();');
  const settings = JSON.parse(db.sql(`SELECT json_object_agg(name,setting) FROM pg_settings WHERE name IN
    ('shared_buffers','work_mem','jit','synchronous_commit','fsync','full_page_writes','max_connections','wal_level',
     'checkpoint_timeout','max_wal_size','autovacuum','wal_compression','wal_sync_method','track_counts','track_functions')`));
  const databasePins: DatabasePins = {
    imageID: docker('inspect', '--format', '{{.Image}}', db.name),
    docker: JSON.parse(docker('info', '--format', '{"version":{{json .ServerVersion}},"cpus":{{json .NCPU}},"memory":{{json .MemTotal}}}')),
    postgres, settings, sqlxMigrations: {},
  };
  const metadata = {
    label, startedAt: new Date(started).toISOString(), dirty: command('git', 'status', '--short'),
    ...localPins, host, extension: extension?.link,
    containerStats: docker('stats', '--no-stream', '--format', '{{json .}}'),
    competingContainers: docker('ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Status}}'),
  };
  save('metadata.json', { ...metadata, ...databasePins });
  for (const arm of arms) {
    const tree = join(temp, arm);
    db.migrate(`base_${arm}`, join(tree, 'server/migrations'), join(tree, grantsFile), rolesFile);
    databasePins.sqlxMigrations[arm] = JSON.parse(db.sql(`SELECT json_agg(t) FROM
      (SELECT version,encode(checksum,'hex') checksum FROM _sqlx_migrations ORDER BY version)t`, `base_${arm}`));
  }
  save('metadata.json', { ...metadata, ...databasePins });
  if (originalPins) verifyRunPins(originalPins, databasePins);
  if (extension) for (const name of points.map(pointName)) {
    const frontierFile = `${name}-frontier.json`;
    copyFileSync(join(extension.link.from, frontierFile), join(out, frontierFile));
    if (extension.link.points.includes(name)) continue;
    const file = `${name}-pairs.json`;
    copyFileSync(join(extension.link.from, file), join(out, file));
  }
  for (const job of jobs) {
    check();
    const { index, point, name, pairs } = job;
    console.log(`Point ${index + 1}/${points.length} ${name}`);
    const seed = fixture(point, channels);
    for (const arm of arms) {
      db.clone(`seed_${arm}`, `base_${arm}`);
      db.sql(seed, `seed_${arm}`);
    }
    if (!extension) {
      const measureFrontier = async (arm: typeof arms[number]) => {
        check();
        const seedName = `seed_${arm}`;
        const writer = await measureWriterFrontier(db, seedName, point);
        const { frontier: multiWriter } = await measureMultiChannel(db, seedName, point, 'pl');
        if (!multiWriter) throw new Error(`missing frontier path evidence: ${name} ${arm} multiWriter`);
        return { writer, multiWriter };
      };
      job.frontierEvidence = { eager: await measureFrontier('eager'), d: await measureFrontier('d') };
      save(`${name}-frontier.json`, job.frontierEvidence);
      requirePointFrontier(point, job.frontierEvidence);
    }
    for (const { repeat, order } of job.pending) {
      const trials = new Map<typeof arms[number], { sample: Trial; oracle: Record<string, unknown> }>();
      for (const arm of order) {
        check();
        const prefix = `${name}-r${repeat + 1}-${arm}`;
        const topicPositionFiles = Object.fromEntries(stages.map(stage => [stage, `${prefix}-${stage}-topic-positions.jsonl.gz`]));
        const seedName = `seed_${arm}`;
        db.clone('trial', seedName);
        const { sample, oracle, lockSamples, readPlans, writerWal, holdMs, readSession, roles, ...raw } =
          await measure(db, 'trial', point, arm, repeat, { sql: reads[arm], repetitions: readRepetitions,
            topicPositionPath: stage => join(out, topicPositionFiles[stage]) }).finally(() => db.drop('trial'));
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
        const { samples: multiChannelSenders, roles: multiRoles, ...multiChannelEvidence } =
          await measureMultiChannel(db, seedName, point);
        const trial = { ...sample, variant: arm, insertedRows, writerWal, holdMs, flags, readSession, multiChannelSenders,
          roles: { ...roles, ...multiRoles } };
        save(`${prefix}.json`, { label, order, ...raw, sample: trial,
          oracle: compress(`${prefix}-oracle.json.gz`, oracle),
          topicPositionFiles,
          locks: compress(`${prefix}-locks.json.gz`, lockSamples),
          readPlans: compress(`${prefix}-read-plans.json.gz`, readPlans), multiChannelEvidence });
        trials.set(arm, { sample: trial, oracle });
      }
      const a = trials.get('eager'), b = trials.get('d');
      if (!a || !b) throw new Error('missing paired trial');
      const differences = oracleDifferences(a.oracle, b.oracle);
      pairs.push({ repeat, eager: a.sample, d: b.sample, oracleDifferences: differences });
      save(`${name}-pairs.json`, pairs);
    }
    updatePoint(pointResults, job, readRepetitions);
    save('results.json', result);
    for (const arm of arms) db.drop(`seed_${arm}`);
  }
  check();
  const verdict = evaluateRun(pointResults);
  const rehearsalGate = args.rehearsal ? (pointResults.every(p =>
    [p.runtimeRole, p.frontierPath, p.correctness, ...p.reads.map(r => r.plansGate)].every(g => g.verdict === 'pass'))
    ? 'pass' : 'fail') : undefined;
  const elapsedSeconds = (Date.now() - started) / 1000;
  writeFileSync(join(out, 'summary.md'), pairedSummary(pointResults, pilot, verdict, elapsedSeconds, extension?.link, rehearsalGate));
  save('results.json', { ...result, complete: true, elapsedSeconds, verdict, rehearsalGate });
  console.log(`${label} · ${rehearsalGate ?? verdict} · ${elapsedSeconds.toFixed(1)} s · ${join(out, 'summary.md')}`);
  if (verdict === 'fail' || rehearsalGate === 'fail') process.exitCode = 1;
} catch (error) {
  save('failure.json', { label, error: String(error), elapsedSeconds: (Date.now() - started) / 1000 });
  throw error;
} finally {
  try { db.cleanup(); } finally { rmSync(temp, { recursive: true, force: true }); }
}
