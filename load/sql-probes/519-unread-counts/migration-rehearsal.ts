import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseCpuSets } from '../../harness-core/cpusets.ts';
import { outsideCheckout } from '../../proxy-target.ts';
import { f2Migration, hashFile } from './f2-arm.ts';
import { include, rehearsalPlan, rollback, seedFiles, seedScript, usage } from './migration-rehearsal-plan.ts';
import { rehearsalImage, rehearsalPostgres } from './migration-rehearsal-postgres.ts';
import { reportLabel, sanityResult, writeRehearsalReport, type Check, type Inventory, type Report, type Step } from './migration-rehearsal-report.ts';
import { countsCheck, forwardReads, inventory, transaction } from './migration-rehearsal-sql.ts';
import { rehearsalSources } from './migration-rehearsal-sources.ts';
import { makeTraversable, stageSql } from './stage-sql.ts';
import { requireMeasurementSlice } from './standalone-containers.ts';

const { values } = parseArgs({ options: {
  size: { type: 'string' }, out: { type: 'string' }, smoke: { type: 'boolean' },
  'cpu-sets': { type: 'string' }, help: { type: 'boolean' },
} });
if (values.help) {
  console.log(usage);
  process.exit(0);
}
if (!values.out) throw new Error(usage);
const smoke = values.smoke === true;
const plan = rehearsalPlan(values.size, smoke);
const markerPath = process.env.FUKULOW_HOST_BUSY;
const marker = markerPath ? readFileSync(markerPath, 'utf8').trim() : null;
if (!smoke && !marker) throw new Error('--size needs FUKULOW_HOST_BUSY=<path of the held host-busy marker>');
const cpuSets = values['cpu-sets'] === undefined ? undefined : parseCpuSets(values['cpu-sets'], cpus().length);
if (!smoke && platform() === 'linux' && !cpuSets) throw new Error('--size on Linux needs --cpu-sets');

const root = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
process.chdir(root);
const out = outsideCheckout(values.out);
mkdirSync(out, { mode: 0o700 });
const report: Report = {
  label: reportLabel, plan, startedAt: new Date().toISOString(), concurrentSends: false,
  lockTiming: 'included in total', sources: {}, steps: [],
  environment: { image: rehearsalImage, hostBusy: marker, cpuSets: cpuSets ?? null,
    platform: platform(), release: release(), cpus: cpus().length, memoryBytes: totalmem(), node: process.version },
};

const abort = new AbortController();
const onInterrupt = () => abort.abort(new Error('interrupted'));
process.on('SIGINT', onInterrupt);
process.on('SIGTERM', onInterrupt);

let work: string | undefined;
let postgres: ReturnType<typeof rehearsalPostgres> | undefined;
let active = 'Prepare rehearsal inputs';
try {
  const sources = rehearsalSources(root, smoke);
  const files = [...seedFiles, rollback];
  const sourceDir = fileURLToPath(new URL('sql', import.meta.url));
  work = mkdtempSync(join(realpathSync(tmpdir()), 'fk519-rehearsal-'));
  stageSql(sourceDir, work, files);
  makeTraversable(work);
  report.sources = { ...sources.provenance, hashes: {
    ...sources.provenance.hashes,
    ...Object.fromEntries(files.map(name => [`load/sql-probes/519-unread-counts/sql/${name}`, hashFile(join(work!, 'sql', name))])),
  } };

  active = 'Start PostgreSQL';
  if (cpuSets) requireMeasurementSlice(cpuSets);
  const db = postgres = rehearsalPostgres(work, plan, cpuSets, abort.signal);
  Object.assign(report.environment, await db.start());

  async function step(name: string, sql: string, record?: (output: string, entry: Step) => void) {
    active = name;
    console.log(name);
    const { timing, output } = await db.step(sql, plan.stepTimeoutMs);
    const entry = { name, timing };
    report.steps.push(entry);
    record?.(output, entry);
  }

  async function check(phase: string) {
    await step(`message_counts_check (${phase})`, transaction(countsCheck, true), (output, entry) => {
      const result = JSON.parse(output) as Check;
      entry.check = result;
      if (result.organizations !== plan.fixture.organizations || result.mismatches !== 0) {
        throw new Error(`message_counts_check: ${result.mismatches} mismatches across ${result.organizations} Organizations`);
      }
    });
    await step(`Row counts (${phase})`, transaction(inventory, true), (output, entry) => {
      entry.rows = JSON.parse(output) as Inventory;
    });
  }

  async function forward(name: string, phase: string) {
    await step(name, transaction(sources.forward));
    await check(phase);
    await step(`Main/Topic read sample (${phase})`, transaction(forwardReads, true), (output, entry) => {
      const values = output ? JSON.parse(output) as Parameters<typeof sanityResult>[0] : null;
      entry.sanity = values ? sanityResult(values) : 'missing';
      report.sources[`readSample:${phase}`] = values;
    });
  }

  await step('Install pre-A3 schema', sources.base.map(({ sql }) => transaction(sql)).join('') +
    transaction("SELECT set_config('fukulow.app_password', 'probe', true) \\g /dev/null\n" + sources.roles + '\n' + sources.grants));
  await step('Seed including Create log', transaction(seedScript(plan)));
  await step('VACUUM ANALYZE (pre-A3 seed)', 'VACUUM ANALYZE;');
  for (const { name, sql } of sources.pref2) await step(name, transaction(sql));
  await step('VACUUM ANALYZE (pre-F2)', 'VACUUM ANALYZE;');
  await check('pre-F2');
  await forward(`F2 forward (${f2Migration})`, 'forward');
  await step('F2 rollback', transaction(include(rollback)));
  await check('rollback');
  await forward('F2 roll-forward', 'roll-forward');
  abort.signal.throwIfAborted();
  report.completedAt = new Date().toISOString();
} catch (error) {
  report.failure = { step: active, detail: String(error) };
} finally {
  try {
    await postgres?.remove();
    if (work) rmSync(work, { recursive: true, force: true });
  } catch (error) {
    const detail = String(error);
    if (report.failure) report.failure.detail += `\nCleanup: ${detail}`;
    else report.failure = { step: 'Clean up PostgreSQL', detail };
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onInterrupt);
    writeRehearsalReport(out, report);
  }
}
if (report.failure) {
  console.error(`${report.failure.step}: ${report.failure.detail}`);
  process.exitCode = 1;
}
