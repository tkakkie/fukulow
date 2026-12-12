// Run from the worktree root. The paired-run.ts entry point retains D's historical verdict.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';
import { aaPoints, retainAAEvidence, requireAAEvidence, requireAARehearsal, runAA } from './c-aa.ts';
import { costLabel, costReport } from './c-cost-report.ts';
import { costTrial, type CostTrial } from './c-cost-trial.ts';
import { restoreExtension, type CResults, type PointResult } from './c-extension.ts';
import { proveAcl, proveInitializer, switchState, type InitializerMargin } from './c-evidence.ts';
import { recordFailure } from './c-fail-fast.ts';
import { cFixture, pointId, type CPoint } from './c-fixture.ts';
import { compareOracles, cOrder, requireOracles, scorePoint, type Arm, type CPair, type TrialMetrics } from './c-gates.ts';
import { cReadSources, cReadSql } from './c-read-sql.ts';
import { measureLifecycle } from './c-lifecycle.ts';
import { cOptions } from './c-options.ts';
import { planLabel, planPoint, planReport, planSummaryTable } from './c-plan-report.ts';
import { planTrial, plansPerCell } from './c-plan-trial.ts';
import { cTrial } from './c-trial.ts';
import { reviewTimedPair, type CapturedTrial } from './c-timed-review.ts';
import { nestedInitializer } from './c-nested-writer.ts';
import { reviewPlan, reviewPlanSeries } from './c-match-review.ts';
import { initializerMarginPoints, initializerMarginProblem, rehearsalBudget, rehearsalLabel, rehearsalPlan, tinyLabel, rehearsalReads,
  runRehearsal, type InitializerMargins } from './c-rehearsal.ts';
import { Database, docker, image } from './database.ts';
import { grantsFile, resolveArm, sha256 } from './paired-arms.ts';
import { combined, inconclusive } from './paired-gates.ts';
import { hostFingerprint } from './paired-pins.ts';
import { fullReadRepetitions, lookSchedule, pilotPairs } from './paired-rules.ts';
import { senderBaselineMethod } from './sender-timing.ts';
import { mutation, org, revoke, sender } from './sql.ts';

import { cHostGuard, cWorkloadLabel } from './c-claim.ts';
import type { CControl } from './c-control.ts';
import { cLimits, cLimitPins, cPointCaps, cSessionCap } from './c-limits.ts';
import type { Capture } from './c-supervisor.ts';

const rejectedScore = (score: PointResult) => score.verdict === 'fail' || score.rehearsal === 'fail';

export function timedResult(scores: PointResult[], rehearsal: boolean, tiny: boolean) {
  const rustGate = inconclusive('requires exact-SHA green Rust lock-order, race, denial, migration, conversion and restore proof');
  const verdict = combined([...scores.map(p => ({ verdict: p.verdict, reason: pointId(p.point) })), rustGate]);
  const rehearsalGate = rehearsal ? combined(scores.map(s => ({ verdict: s.rehearsal, reason: pointId(s.point) }))) : undefined;
  const failed = scores.find(rejectedScore);
  const withheld = scores.find(score => score.notEvaluated)?.notEvaluated;
  const complete = !failed && !withheld && (!rehearsal || rehearsalGate === 'pass');
  const evaluation = failed ? { status: 'FAIL', reasons: [`${pointId(failed.point)} failed a registered gate`] }
    : { status: 'NOT EVALUATED', reasons: [
      ...(tiny ? ['registered A/A is outside the tiny diagnostic'] : []),
      ...(rehearsal ? ['rehearsal is outside product inference'] : [rustGate.reason]),
      ...scores.flatMap(score => [
        ...(score.notEvaluated ? [score.notEvaluated] : []),
        ...(score.evidence.verdict !== 'pass' ? [score.evidence.reason] : []),
        ...(score.lifecycle?.overlap.verdict === 'inconclusive' ? [score.lifecycle.overlap.reason] : []),
      ]),
    ] };
  return { complete, verdict, rustGate, rehearsalGate, evaluation };
}

export async function collectC(argv: string[], capture: Capture, guard: ReturnType<typeof cHostGuard>, control: CControl) {
  const { args, cost, planOnly, rehearsal, points } = cOptions(argv);
  const diagnostic = rehearsal || Boolean(args.tiny);
  const { repo, out, temp, revision } = capture;
  const command = (name: string, ...argv: string[]) => execFileSync(name, argv, { encoding: 'utf8' }).trim();
  if (rehearsal) control.stage('checkout-preflight');
  const pinnedNode = rehearsal ? readFileSync('.node-version', 'utf8').trim() : capture.pinnedNode;
  const dirty = rehearsal ? command('git', 'status', '--short') : capture.dirty;
  if (rehearsal && (process.platform !== 'linux' || !/^[0-9a-f]{40}$/.test(revision) || dirty ||
      revision !== command('git', 'rev-parse', 'HEAD') || process.version !== `v${pinnedNode}`)) {
    throw new Error('rehearsal requires the registered clean HEAD SHA on Ubuntu with pinned Node');
  }
  if (rehearsal) control.stage('session-setup');
  mkdirSync(temp);
  const extension = args.extend ? restoreExtension(args.extend, args.points!, revision) : undefined;
  const look = diagnostic || planOnly || cost ? null : extension?.look ?? lookSchedule[0];
  const repetitions = planOnly ? plansPerCell : diagnostic ? rehearsalReads : fullReadRepetitions;
  const selected = extension?.selected ?? points.map(pointId);
  const json = (object: unknown) => JSON.stringify(object, null, 2) + '\n';
  const write = (file: string, bytes: string | Buffer) => {
    const path = join(out, file);
    writeFileSync(path + '.partial', bytes);
    renameSync(path + '.partial', path);
  };
  const save = (file: string, object: unknown) => write(file, json(object));
  const db = new Database(cost ? undefined : { name: capture.container, label: cWorkloadLabel, sql: {
    settings: [`lock_timeout=${cLimits.sql.ordinary.lock}`, `statement_timeout=${cLimits.sql.ordinary.statement}`],
    reportError: control.sqlFailure,
  }});
  const label = cost ? costLabel : planOnly ? planLabel : rehearsal ? rehearsalLabel : args.tiny ? tinyLabel : 'HYBRID C PAIRED MEASUREMENT';
  const check = guard.check;
  if (extension) control.ceiling(cSessionCap(false, points, selected, extension.look.index));
  const results: CResults & { label?: string } = { complete: false, rehearsal, points, look, lookSchedule, readRepetitions: repetitions,
    selected, records: { ...extension?.source.records }, parent: extension?.parent, ...(diagnostic && { label }) };
  const scores = () => Object.values(results.records).map(record => record.score);
  const planRecords: Record<string, ReturnType<typeof planPoint>> = {};
  const planPoints = rehearsal ? rehearsalPlan : points;
  const planFile = rehearsal ? 'plan.json' : 'results.json';
  const margins: InitializerMargins = {};
  const costTrials: Partial<Record<Arm, CostTrial>> = {};
  const saveCost = (complete: boolean) => {
    if (cost) save('cost.json', costReport(cost.point, cost.index, revision, cost.capSeconds, costTrials, complete));
  };
  const withhold = (reason: string): never => {
    control.notEvaluated(reason);
    throw new Error(reason);
  };
  try {
    saveCost(false);
    if (!cost) save('results.json', planOnly ? planReport(points, planRecords, false) : results);
    control.stage('product-setup');
    const product = resolveArm(repo, revision, temp, cReadSources);
    const source = (file: string) => readFileSync(join(temp, 'server/src', file), 'utf8');
    const readSql = cReadSql(source);
    save('read-sql.json', readSql);
    const sourceFiles = readdirSync('load/unread-init').filter(f => /\.(ts|sql)$/.test(f) && !/\.test(?:\.integration)?\.ts$/.test(f))
      .map(f => `load/unread-init/${f}`).concat('load/compose.yml', 'deploy/db-roles.sql', 'load/reactions-629/ubuntu-claim.ts',
        'load/launcher/host-busy.ts', 'load/reactions-629/bounded-exec.ts');
    const sourceHashes = Object.fromEntries(sourceFiles.map(f => [f, sha256(readFileSync(f))]));
    let aaEvidence: ReturnType<typeof retainAAEvidence> | undefined;
    if (look) {
      control.stage('aa-admission');
      try {
        if (extension) {
          const pin = requireAAEvidence(extension.pins.aaEvidence, revision);
          aaEvidence = retainAAEvidence(revision, file => readFileSync(join(extension.parent, file)), write, pin);
        } else {
          const dir = args['rehearsal-evidence'];
          if (!dir) throw new Error('formal collection requires --rehearsal-evidence with passing A/A');
          const read = (file: string) => readFileSync(join(dir, file), 'utf8');
          requireAARehearsal(JSON.parse(read('manifest.json')), JSON.parse(read('pins.json')),
            JSON.parse(read('metadata.json')), JSON.parse(read('results.json')), {
              revision, limitsSha256: cLimitPins.limitsSha256, node: process.version, sourceHashes,
            });
          aaEvidence = retainAAEvidence(revision, file => readFileSync(join(dir, file)), write);
        }
      } catch (error) {
        return withhold(`A/A admission evidence unavailable: ${String(error)}`);
      }
    }
    const roles = join(temp, 'db-roles.sql');
    writeFileSync(roles, readFileSync('deploy/db-roles.sql'));
    const host = hostFingerprint();
    const hostState = () => ({ uptime: command('uptime'), processes: command('ps', '-axo', 'pid,pcpu,comm'),
      disk: command('df', '-k', out), containers: docker('ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Status}}') });
    save('host-before.json', hostState());
    console.log(`${label} · ${out} · owned container ${db.name}`);
    control.stage('postgres-start');
    if (rehearsal) check();
    db.start();
    if (rehearsal) control.stage('postgres-ready');
    await db.ready();
    control.stage('postgres-migrate');
    db.migrate('c_base', join(temp, 'server/migrations'), join(temp, grantsFile), roles);
    save('acl.json', proveAcl(db, 'c_base', cost ? undefined :
      recordFailure(control, evidence => save('acl-failure.json', evidence))));
    const pins = {
      product, arms: { eager: product.commit, c: product.commit }, sourceHashes, node: process.version, pinnedNode,
      sqlx: command('sqlx', '--version'), image, imageID: docker('inspect', '--format', '{{.Image}}', db.name),
      postgres: db.sql('SELECT version();'), host,
      ...(cost ? { capSeconds: cost.capSeconds } : {
        ...cLimitPins, ...(planOnly ? { plansPerCell } : { repetitions, senderBaselineMethod }),
      }),
      docker: JSON.parse(docker('info', '--format', '{"version":{{json .ServerVersion}},"cpus":{{json .NCPU}},"memory":{{json .MemTotal}}}')),
      readSqlHash: sha256(json(readSql)),
      ...(aaEvidence ? { aaEvidence } : {}),
      fixtureHashes: Object.fromEntries((rehearsal ? [...rehearsalPlan, ...points] : points)
        .map(point => [pointId(point), sha256(cFixture(point))])),
      settings: JSON.parse(db.sql(`SELECT json_object_agg(name,setting) FROM pg_settings WHERE name IN
        ('shared_buffers','work_mem','jit','synchronous_commit','fsync','full_page_writes','max_connections','wal_level',
         'checkpoint_timeout','max_wal_size','autovacuum','wal_compression','wal_sync_method','track_counts','track_functions'${cost ? '' : ",'lock_timeout','statement_timeout'"})`, 'c_base')),
      migrations: JSON.parse(db.sql(`SELECT json_agg(t) FROM
        (SELECT version,encode(checksum,'hex') checksum FROM _sqlx_migrations ORDER BY version)t`, 'c_base')),
    };
    if (extension && !isDeepStrictEqual(pins, extension.pins)) throw new Error('extension pins differ from the parent run');
    save('pins.json', pins);
    save('metadata.json', { label, dirty, start: new Date().toISOString(), parent: extension?.parent, points, selected, look,
      ...(rehearsal && { budget: rehearsalBudget() }) });
    for (const old of extension?.inherited ?? []) {
      write(`${old.name}-pairs.json`, old.pairText);
      write(`${old.name}-paths.json`, old.pathText);
    }
    const fixture = (point: CPoint, index: number, stem: string, plan: boolean) => {
      const id = pointId(point);
      control.stage(plan && rehearsal ? 'plan-point-output' : 'point-output', { point: id });
      check();
      console.log(rehearsal ? `Point ${id}` : `Point ${index + 1}/${points.length} ${id}`);
      const seed = cFixture(point);
      write(`${stem}-fixture.sql`, seed);
      save(`${stem}-workload.json`, { mutation: point.operation === 'regrant' ? [revoke, mutation(point)] : [mutation(point)],
        ...(plan || cost ? { postAccessMessage: sender } : { sender }) });
      return seed;
    };
    const saveMargins = () => save('initializer-margin.json', { label, expectedPoints: initializerMarginPoints, records: margins });
    const collectPlan = async (point: CPoint, index: number) => {
      const id = pointId(point);
      const stem = rehearsal ? `plan-${id}` : id;
      const seed = fixture(point, index, stem, true);
      const caps = cPointCaps(point);
      const order = cOrder(index, 0);
      const trials = new Map<Arm, Awaited<ReturnType<typeof planTrial>>>();
      for (const arm of order) {
        check();
        const prefix = `${stem}-${arm}`;
        const topicFile = (stage: string) => join(out, `${prefix}-${stage}-topic-positions.jsonl.gz`);
        await control.within('plan arm', caps.setup, { phase: 'plan', point: id, arm, repeat: 0 }, async () => {
          const fail = recordFailure(control, evidence => save(`${prefix}-gate-failure.json`, { point, arm, evidence }));
          const recordMargin = rehearsal && margins[id] ? (margin: InitializerMargin) => {
            control.stage('initializer-margin-output');
            margins[id][arm] = margin;
            saveMargins();
          } : undefined;
          const trial = await planTrial(db, point, seed, arm === 'c', readSql, topicFile, check, control, fail,
            join(out, `${prefix}-nested-initializer.log.gz`), recordMargin);
          control.stage('plan-output');
          write(`${prefix}-plans.json.gz`, gzipSync(json({ label, point, arm, ...trial })));
          trials.set(arm, trial);
        });
      }
      const eager = trials.get('eager')!;
      const c = trials.get('c')!;
      for (const trial of [eager, c]) requireOracles({ ...point, lifecycle: false }, trial.oracle);
      const record = planPoint(point, order, { eager, c });
      const reason = `${id} oracle differences: ${record.oracleDifferences.join(', ')}`;
      if (record.oracleDifferences.length) control.validFailure(reason);
      planRecords[id] = record;
      save(planFile, planReport(planPoints, planRecords, false));
      if (record.oracleDifferences.length) {
        throw new Error(reason);
      }
    };
    const collectTimed = async (point: CPoint, index: number, pairCount: number) => {
      const id = pointId(point);
      const seed = fixture(point, index, id, false);
      const caps = cPointCaps(point);
      const paths: Partial<Record<Arm, Awaited<ReturnType<typeof proveInitializer>> &
        { nested?: Awaited<ReturnType<typeof nestedInitializer>> }>> = {};
      for (const arm of ['eager', 'c'] as const) {
        await control.within('seed/path arm', caps.setup, { phase: 'seed-clone', point: id, arm }, async () => {
          const name = `c_seed_${arm}`;
          db.clone(name, 'c_base');
          control.stage('fixture-seed');
          db.sql(seed, name);
          if (arm === 'c') db.sql(`INSERT INTO public.unread_snapshot_enabled VALUES (${org});`, name);
          switchState(db, name, arm === 'c');
          if (!extension) {
            const fail = recordFailure(control, evidence => save(`${id}-${arm}-path-failure.json`, { point, arm, evidence }));
            const nested = arm === 'c' && point.operation === 'public' && point.members >= 100
              ? await nestedInitializer(db, name, point, join(out, `${id}-nested-initializer.log.gz`), fail) : undefined;
            paths[arm] = { ...await proveInitializer(db, 'c_path', name, point, arm === 'c', control, fail), nested };
            control.stage('initializer-output');
            save(`${id}-${arm}-path.json`, paths[arm]);
            if (paths.eager && paths.c) save(`${id}-paths.json`, paths);
          }
        });
      }
      const pairs = extension?.inherited.find(old => old.name === id)?.pairs ?? [];
      for (let repeat = pairs.length; repeat < pairCount; repeat++) {
        await control.within('timed pair', caps.pair, { phase: 'timed-pair', point: id, repeat }, async () => {
          const order = cOrder(index, repeat);
          const trials = new Map<Arm, CapturedTrial & { metrics: TrialMetrics; oracle: Record<string, unknown> }>();
          for (const arm of order) {
            check();
            await control.within('timed arm', caps.arm, { phase: 'timed-arm', point: id, arm, repeat }, async () => {
              const prefix = `${id}-r${repeat + 1}-${arm}`;
              const topicFiles: Record<string, string> = {};
              const topicFile = (stage: string) => {
                const file = `${prefix}-${stage}-topic-positions.jsonl.gz`;
                topicFiles[stage] = file;
                return join(out, file);
              };
              const enabled = arm === 'c';
              const seed = `c_seed_${arm}`;
              const fail = recordFailure(control, evidence => save(`${prefix}-gate-failure.json`, { point, arm, repeat, evidence }));
              const trial = await cTrial(db, seed, point, enabled, readSql, repetitions, topicFile, control, fail);
              const lifecycle = point.lifecycle ? await measureLifecycle(db, seed, point, enabled, readSql, topicFile('lifecycle-marked'), control, fail) : undefined;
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
              control.stage('timed-arm-output');
              write(`${prefix}.json.gz`, gzipSync(json({ point, label, arm, repeat, order, topicFiles, trial, lifecycle })));
              trials.set(arm, { metrics, oracle, trial, lifecycle });
            });
          }
          const eager = trials.get('eager')!;
          const c = trials.get('c')!;
          for (const trial of [eager, c]) requireOracles(point, trial.oracle);
          const differences = compareOracles(point, eager.oracle, c.oracle);
          if (differences.length) control.validFailure(`${id} repeat ${repeat} oracle differences: ${differences.join(', ')}`);
          const review = reviewTimedPair(point, eager, c, repetitions);
          if (repeat === 0 && paths.eager && paths.c) {
            reviewPlanSeries(review, 'initializer writer', paths.eager.plans, paths.c.plans, point.operation === 'regrant' ? 2 : 1);
            for (const plan of paths.c.nested?.plans ?? []) reviewPlan(review, 'nested initializer', undefined, plan);
          }
          pairs.push({ repeat, order, eager: eager.metrics, c: c.metrics, differences, review });
          control.stage('timed-pair-output');
          save(`${id}-pairs.json`, pairs);
          if (differences.length) throw new Error(`${id} repeat ${repeat} oracle differences: ${differences.join(', ')}`);
        });
      }
      results.records[id] = { score: scorePoint(point, index, pairs, look, repetitions, rehearsal ? pairCount : undefined),
        pairHash: sha256(json(pairs)), pathHash: sha256(readFileSync(join(out, `${id}-paths.json`))) };
      if (rejectedScore(results.records[id].score)) {
        const summary = timedResult(scores(), diagnostic, Boolean(args.tiny));
        const reason = summary.evaluation.reasons[0];
        control.validFailure(reason);
        save('results.json', { ...results, ...summary });
        throw new Error(reason);
      }
      save('results.json', results);
      control.stage('point-cleanup');
      for (const arm of ['eager', 'c'] as const) {
        if (rehearsal) control.stage('point-cleanup', { arm });
        db.drop(`c_seed_${arm}`);
      }
      if (rehearsal) control.stage('point-complete', { arm: undefined, repeat: undefined });
    };
    if (rehearsal) {
      save(planFile, planReport(planPoints, planRecords, false));
      for (const id of initializerMarginPoints) margins[id] = {};
      saveMargins();
      let planWarnings: string[] = [];
      await runRehearsal({
        stage: phase => control.stage(phase, { point: undefined, arm: undefined, repeat: undefined }),
        withhold,
        plan: collectPlan,
        planReadiness() {
          const report = planReport(planPoints, planRecords, true);
          save(planFile, report);
          const marginProblem = initializerMarginProblem(margins);
          if (marginProblem) return marginProblem;
          if (Object.values(planRecords).some(({ writer, cells }) => writer.temp.length || cells.some(cell => cell.review.temp.length))) {
            return 'plan pass requires temporary I/O review; see plan.json';
          }
          planWarnings = report.evaluation.pending;
        },
        async aa() {
          const aa = await runAA(db, readSql, control, check, (file, evidence) => {
            const bytes = file.endsWith('.gz') ? gzipSync(json(evidence)) : json(evidence);
            write(file, bytes);
            return sha256(bytes);
          });
          return aa.length === aaPoints.length && aa.every(point => point.pass);
        },
        timed: collectTimed,
        aggregate() {
          const summary = timedResult(scores(), true, false);
          if (planWarnings.length) {
            summary.complete = false;
            summary.rehearsalGate = 'inconclusive';
            summary.evaluation.reasons.push(...planWarnings.map(warning => `unresolved C-specific warning: ${warning}`));
          }
          return summary;
        },
        report(summary) {
          save('host-after.json', hostState());
          save(summary.complete ? 'results.pending.json' : 'results.json', { ...results, ...summary });
          const reasons = summary.evaluation.reasons.map(reason => `- ${reason.replaceAll('\n', '\n  ')}`);
          const marginRows = Object.entries(margins).flatMap(([point, arms]) => Object.entries(arms).map(([arm, margin]) =>
            `| ${point} | ${arm} | ${(margin.roundTripMs / 1000).toFixed(3)} | ${(margin.remainingLowerBoundMs / 1000).toFixed(3)} |`));
          write('report.md', [`# ${label}`, '', `The readiness gate is ${summary.rehearsalGate}.`, '',
            `Completed all ${rehearsalPlan.length} plan pairs, the three A/A controls, and ${scores().length} timed points.`,
            'See `plan.json`, `aa.json` and `results.json` for the matched records.', '', ...reasons, '',
            'Initializer access used `track_functions=pl` with a 3,000 s statement cap.', '',
            '| Point | Arm | Round trip (s) | Remaining margin, lower bound (s) |', '|---|---|---:|---:|', ...marginRows, ''].join('\n'));
          console.log(`${label} · ${summary.rehearsalGate} · ${join(out, 'results.json')}`);
          if (!summary.complete) withhold('timed rehearsal readiness did not pass; see report.md and results.json');
        },
      });
      return;
    }
    for (const [index, point] of points.entries()) {
      const id = pointId(point);
      if (!selected.includes(id)) continue;
      if (cost) {
        const seed = fixture(point, index, id, false);
        for (const arm of cOrder(cost.index, 0)) {
          check();
          const topicFile = (stage: string) => join(out, `${id}-${arm}-${stage}-topic-positions.jsonl.gz`);
          costTrials[arm] = await costTrial(db, point, seed, arm, readSql, cost.capSeconds, topicFile);
          saveCost(false);
        }
      } else if (planOnly) {
        await collectPlan(point, index);
      } else {
        await collectTimed(point, index, look?.cumulativePairs ?? pilotPairs);
      }
    }
    control.stage('session-output', { point: undefined });
    check();
    if (cost) {
      save('host-after.json', hostState());
      saveCost(true);
      console.log(`${label} · ${join(out, 'cost.json')}`);
    } else if (planOnly) {
      const report = planReport(points, planRecords, true);
      save('host-after.json', hostState());
      save('results.pending.json', report);
      console.log(`${label} · ${join(out, 'results.json')}\n${planSummaryTable(points, report.summary)}`);
    } else {
      const pointScores = scores();
      const summary = timedResult(pointScores, diagnostic, Boolean(args.tiny));
      save('host-after.json', hostState());
      save(summary.complete ? 'results.pending.json' : 'results.json', { ...results, ...summary });
      console.log(`${label} · ${summary.rehearsalGate ?? summary.verdict} · ${join(out, 'results.json')}`);
      const withheld = pointScores.find(score => score.notEvaluated);
      if (withheld) return withhold(`${pointId(withheld.point)}: ${withheld.notEvaluated}`);
      if (!summary.complete) process.exitCode = 1;
    }
  } catch (error) {
    if (cost) save('failure.json', { label, error: String(error) });
    throw error;
  } finally {
    if (cost) {
      try { db.cleanup(); } finally { rmSync(temp, { recursive: true, force: true }); }
    }
  }
}
