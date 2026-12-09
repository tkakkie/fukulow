import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { callerLock } from '../d3r-leak/host.ts';
import { readFixture, verifyFixture } from './fixture.ts';
import { localDocker } from './host.ts';
import { jointEligibility } from './joint-eligibility.ts';
import { jointExactness, type JointExactness } from './joint-exactness.ts';
import { frozenCensus, matchesR6Visibility, verifyJointCensus } from './joint-fixture.ts';
import { jointLeak } from './joint-leak.ts';
import { checkJointVisibility, jointHost, jointVisibility, measureJoint, t1Winners } from './joint-measure.ts';
import { observeJoint } from './joint-observations.ts';
import { jointPages, type Arm } from './joint-pages.ts';
import { hash, jointPlan } from './joint-plan.ts';
import { judgeJoint } from './joint-verdict.ts';
import { outputDirectory } from './output.ts';
import { fingerprints } from './validity.ts';
import { assertSourceDriftFree, checkout } from './variants.ts';

const directory = new URL('./', import.meta.url);
const harnessFiles = () => readdirSync(directory).filter(name => name.endsWith('.ts') || name === 'drop-caches.sh').sort();
const fingerprint = (files: string[]) => hash(JSON.stringify(Object.fromEntries(files.map(file =>
  [file, hash(readFileSync(new URL(file, directory)))]))));
const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8'));
const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], {encoding: 'utf8'}).trim();
const label = 'DIAGNOSTIC';
type Assessment = Omit<ReturnType<typeof jointEligibility>, 'errors'> & {
  sqlHashes: Record<Arm, string>; planHash: string;
};

async function main() {
  const {values} = parseArgs({options: {
    'check-plan': {type: 'boolean'}, 'verify-sql': {type: 'boolean'}, preflight: {type: 'boolean'},
    run: {type: 'boolean'}, report: {type: 'boolean'}, fixture: {type: 'string'}, queries: {type: 'string'},
    out: {type: 'string'}, 'test-report': {type: 'string'}, 'preflight-report': {type: 'string'},
    'baseline-run': {type: 'string'}, go: {type: 'string'}, leak: {type: 'string'},
  }});
  assert.equal(['check-plan', 'verify-sql', 'preflight', 'run', 'report'].filter(mode => values[mode as keyof typeof values]).length,
    1, 'Select one joint stage: --check-plan, --verify-sql, --preflight, --run or --report');
  assert.equal(process.version, 'v26.13.1');
  const pages = jointPages();
  const plan = jointPlan(pages);
  const {sqlHashes} = plan;
  const planHash = hash(JSON.stringify(plan));
  const files = harnessFiles();
  const harnessHash = fingerprint(files);
  if (values['check-plan']) {
    assertSourceDriftFree();
    console.log(JSON.stringify({...plan, planHash}, null, 2));
    return;
  }
  assert.ok(values.out, 'Use --out with a new, absolute results directory');
  if (values.run) assert.ok(values.go?.trim(), 'Use --go with the maintainer approval for this run');
  assert.ok(!values.leak || values.report, 'Use --leak with --report');
  const output = outputDirectory(values.out);
  output.save('status.json', {label, status: 'INVALID'});
  try {
    if (values.report) {
      assert.ok(values['baseline-run'], 'Use --baseline-run with the completed joint run directory');
      const source = read<{status: string; stage: string; head: string; planHash: string; harnessHash: string; evidenceHash: string}>(
        join(values['baseline-run'], 'status.json'));
      assert.deepEqual([source.status, source.stage], ['completed', 'run'], 'Joint run is invalid or incomplete');
      assert.equal(source.head, git('rev-parse', 'HEAD'), 'Replay from the commit that recorded the run');
      const evidenceBytes = readFileSync(join(values['baseline-run'], 'evidence.json'));
      assert.equal(hash(evidenceBytes), source.evidenceHash, 'Run evidence bytes differ from its recorded hash');
      const result = JSON.parse(evidenceBytes.toString()) as Assessment;
      assert.equal(source.planHash, planHash, 'Run was recorded with another plan');
      assert.equal(source.harnessHash, harnessHash, 'Run was recorded with another harness; replay from its commit');
      assert.equal(result.planHash, planHash, 'Evidence is from another plan');
      assert.deepEqual(result.sqlHashes, sqlHashes, 'Evidence is from another SQL revision');
      const leak = jointLeak(values.leak, result.sqlHashes);
      output.save('report.json', {label, ...judgeJoint({...result.evidence, leak: leak.gates}), eligibility: result.gates, leak: leak.reports});
      output.save('status.json', {label, status: 'completed', stage: 'report', planHash: result.planHash});
      return;
    }
    assertSourceDriftFree();
    const source = {
      head: git('rev-parse', 'HEAD'), planHash,
      harnessHash,
    };
    if (values['verify-sql']) {
      assert.ok(process.env.SEARCH_ORACLE_POSTGRES, 'Set SEARCH_ORACLE_POSTGRES to an isolated PostgreSQL 18 test container');
      const tests = files.filter(name => name.startsWith('joint-') && /\.test\.(ts|integration\.ts)$/.test(name));
      const tap = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...tests.map(file =>
        fileURLToPath(new URL(file, directory)))], {encoding: 'utf8', maxBuffer: 8_000_000});
      if (tap.error) throw tap.error;
      output.text('tests.tap', tap.stdout);
      assert.equal(tap.status, 0, `Targeted tests failed. See tests.tap. ${tap.stderr}`);
      output.save('status.json', {label, status: 'completed', stage: 'verify-sql', ...source});
      return;
    }

    function checkCheckout() {
      assert.equal(git('status', '--porcelain', '--', 'load', 'deploy', 'server', '.node-version'), '',
        'Use a clean, reviewed checkout for a measurement stage');
      assert.equal(git('rev-parse', 'HEAD'), source.head, 'Checkout changed during the stage');
      assert.equal(fingerprint(harnessFiles()), harnessHash, 'Harness changed during the stage');
      assertSourceDriftFree();
    }
    checkCheckout();
    assert.ok(values.fixture && values.queries, 'Use --fixture and --queries with the archived r6 inputs');
    const fixtureHash = hash(readFileSync(values.fixture));
    const queries = readFileSync(values.queries);
    const data = frozenCensus(queries, fixtureHash);
    const pins = {...source, fixtureHash, queryHash: hash(queries)};
    output.save('plan.json', plan);
    output.text('queries.json', queries.toString('utf8'));
    for (const [arm, sql] of Object.entries(pages)) output.text(`${arm}.sql`, sql);
    output.save('status.json', {label, status: 'INVALID', ...pins, go: values.go});

    const fixture = readFixture(values.fixture);
    localDocker();
    const {session} = callerLock();
    jointHost(fixture, session, output, 'start');
    output.save('fixture.json', {label, ...pins, ...verifyFixture(fixture)});
    const start = jointVisibility(fixture);
    output.event({kind: 'visibility', start});
    assert.ok(matchesR6Visibility(start.terms), 'Churned W1 visibility or vacuum fingerprint differs from r6');

    if (values.preflight) {
      assert.ok(values['test-report'], 'Use --test-report with the completed --verify-sql status.json');
      const tests = read<typeof source & {stage: string; status: string}>(values['test-report']);
      assert.deepEqual([tests.status, tests.stage, tests.head, tests.planHash, tests.harnessHash],
        ['completed', 'verify-sql', source.head, source.planHash, source.harnessHash], 'Targeted tests did not pass for this source');
      await verifyJointCensus(fixture, data, false);
      checkJointVisibility(start, fixture, output);
      jointHost(fixture, session, output, 'end');
      checkCheckout();
      output.save('status.json', {label, status: 'completed', stage: 'preflight', ...pins});
      return;
    }

    assert.ok(values['preflight-report'], 'Use --preflight-report with the completed preflight status.json');
    const prep = read<typeof pins & {stage: string; status: string}>(values['preflight-report']);
    assert.deepEqual([prep.status, prep.stage, prep.head, prep.planHash, prep.harnessHash, prep.fixtureHash, prep.queryHash],
      ['completed', 'preflight', pins.head, pins.planHash, pins.harnessHash, pins.fixtureHash, pins.queryHash],
      'Preflight did not pass for these inputs');
    await verifyJointCensus(fixture, data, false);
    const controls: JointExactness[] = [];
    await jointExactness(fixture, pages, data, record => {
      controls.push(record);
      output.event({kind: 'exactness', ...record});
    });
    const winners = await t1Winners(fixture, pages, data);
    checkJointVisibility(start, fixture, output);
    const records = await measureJoint(fixture, pages, data, session, output, start);
    checkCheckout();
    const observed = observeJoint(records, data, fingerprints(fixture.previous));
    output.save('observations.json', observed);
    assert.deepEqual(observed.errors, [], 'Invalid timed evidence');
    const {errors, ...assessment} = jointEligibility(fixture, data, observed, controls, winners);
    assert.deepEqual(errors, [], 'Invalid exactness evidence');
    const evidenceBytes = JSON.stringify({...assessment, sqlHashes, planHash} satisfies Assessment, null, 2) + '\n';
    output.text('evidence.json', evidenceBytes);
    const leak = jointLeak(undefined, sqlHashes);
    output.save('report.json', {label, ...judgeJoint({...assessment.evidence, leak: leak.gates}), eligibility: assessment.gates});
    output.save('status.json', {label, status: 'completed', stage: 'run', ...pins, go: values.go, evidenceHash: hash(evidenceBytes)});
  } catch (error) {
    const message = String(error);
    output.event({kind: 'failure', message});
    output.save('report.json', {label, verdict: 'INVALID', error: message});
    throw error;
  }
}

main().catch(error => {
  console.error(String(error));
  process.exitCode = 1;
});
