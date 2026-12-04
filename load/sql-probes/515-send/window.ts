import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Message } from '../../../web/src/api-schema.d.ts';
import { relationWal, resolveRelations, verifyRelations, walStartCheckpoint } from '../../diag-621/wal/relation-wal.ts';
import { prepareWalArm } from '../../diag-621/wal/wal-options.ts';
import { autovacuumSQL, channelLogSQL, checksumSQL, prefillSQL, settleSQL } from '../../slice5/fixture.ts';
import { fixture } from '../../slice5/config.ts';
import { seed, send, sleep, type Stack } from '../../slice5/stack.ts';
import { checkClient, configureClient, runClient, uuidPattern, type ClientResult } from './client.ts';
import { bodies, classification, rate, workload, type Body, type Mode, type ProbeArm } from './config.ts';
import { afterWindow, beforeWindow, channelSequence, committedRows, databaseStatsReset, prepareCollector,
  rustCommittedRows, rustWatchedRelations, statementDelta, statementSnapshot, type RustCommit } from './database.ts';
import { commitShape } from './p2-commit-shape.ts';
import { verifyRepeatSettings } from './p2-db.ts';
import type { repeatWindow } from './p2-window.ts';
import { requireCleanWindow, verifiedTermBytes } from './rust-validity.ts';
import { distribution, phaseDistributions, statementSummary, termSummary, tracesFromLogs, triggerSummary, verifyCommits, walPerCommit } from './summary.ts';

export type Save = (file: string, value: Record<string, unknown>) => void;
type FixtureIdentity = { checksum: string; settings: unknown };
export function checkFixture(expected: FixtureIdentity | undefined, actual: FixtureIdentity) {
  if (!/^[0-9a-f]{32}$/.test(actual.checksum)) throw new Error('Fixture checksum missing');
  if (expected && (expected.checksum !== actual.checksum || JSON.stringify(expected.settings) !== JSON.stringify(actual.settings)))
    throw new Error('Fixtures or applied settings differ between arms');
}

// The measurement client is unreachable until fixture, warmup and collector checks pass.
export async function sampleAfterSetup<T>(setup: () => Promise<void>, warmup: () => Promise<number>, before: (warmupCount: number) => T,
  sample: () => Promise<ClientResult>) {
  await setup();
  const warmupCount = await warmup();
  const baseline = before(warmupCount);
  return { baseline, client: await sample() };
}

export async function runWindow(o: { arm: ProbeArm; p1Rust: boolean; body: Body; mode: Mode; names: { warm: string; measured: string }; save: Save;
  client: Pick<Parameters<typeof runClient>[0], 'out' | 'dir' | 'image' | 'run' | 'verify' | 'stack'>;
  repeat?: ReturnType<typeof repeatWindow>;
  walBreakdown?: { withoutMaintenance: boolean };
  checkFixture: (identity: FixtureIdentity) => void; onStart: () => void; checkActive: () => void }) {
  const { stack, dir, out } = o.client;
  const { arm, body, p1Rust, save, repeat, walBreakdown } = o;
  const rustValidity = p1Rust || Boolean(repeat || walBreakdown);
  if (walBreakdown && arm !== 'R') throw new Error('WAL breakdown requires R');
  const schemaArm = arm === 'B' ? 'B' : 'A';
  const plan = workload(o.mode), measuredRate = body === 'short' ? rate : 0;
  const appLogs = () => stack.dc('logs', '--no-color', '--no-log-prefix', 'app');
  let watched: number[] = [];
  try {
    await repeat?.setup();
    const seeded = await seed(stack);
    const readCommits = (seq: number): RustCommit[] => arm === 'S' || arm === 'R' ?
      rustCommittedRows(stack, seeded, seq, walBreakdown?.withoutMaintenance) : committedRows(stack, seeded, arm, seq);
    const { baseline, client } = await sampleAfterSetup(async () => {
      stack.sql('CREATE EXTENSION IF NOT EXISTS pg_stat_statements;');
      stack.sql(autovacuumSQL);
      stack.sql(prefillSQL(seeded.organization, seeded.channels, seeded.channels.map(() => plan.perChannel),
        { members: fixture.members, perChannel: plan.perChannel }));
      stack.sql(channelLogSQL(schemaArm, seeded.organization, seeded.channels));
      const checksum = stack.sql(checksumSQL);
      stack.sql(settleSQL);
      if (walBreakdown) prepareWalArm(stack.sql, walBreakdown.withoutMaintenance);
      const collector = await prepareCollector(stack, seeded, Boolean(repeat));
      if (repeat) verifyRepeatSettings(collector.role.repeat);
      watched = rustValidity ? [...collector.watched, ...rustWatchedRelations(stack, arm)] : collector.watched;
      save('fixture.json', { arm, body, members: fixture.members, channels: fixture.channels, plan, checksum,
        role: collector.role, settings: collector.settings, watched });
      o.checkFixture({ checksum, settings: rustValidity ? { db: collector.settings, role: collector.role } : collector.settings });
      configureClient(dir, seeded, body);
      const seq = channelSequence(stack, seeded);
      if (seq !== plan.perChannel) throw new Error('Initial Channel sequence differs from the fixture');
      const key = randomUUID();
      const sanityBefore = statementSnapshot(stack);
      const response = await send(stack, seeded, 0, seeded.channels[0], { client_message_id: key, body: bodies[body] }) as Message;
      if (response.client_message_id !== key || !uuidPattern.test(response.id))
        throw new Error('Sanity send returned mismatched identifiers');
      const rows = readCommits(seq);
      const sanity = { iteration: 0, key, id: response.id, status: 201, startedMs: 0, elapsedMs: 0 };
      verifyCommits([sanity], rows, seq);
      termSummary(arm, rows);
      if (arm === 'S' || arm === 'R') verifiedTermBytes(arm, rows);
      phaseDistributions(arm, rows, tracesFromLogs(appLogs()));
      statementSummary(arm, statementDelta(sanityBefore, statementSnapshot(stack)), 1);
      o.checkActive();
    }, async () => {
      repeat?.mark('warmupStart');
      let warmupCount = 0;
      if (measuredRate) {
        const seq = channelSequence(stack, seeded);
        const warmup = await runClient({ ...o.client, name: o.names.warm, seconds: plan.shortWarmup, rate: measuredRate });
        save('warmup.json', warmup);
        checkClient(warmup, plan.shortWarmup * measuredRate);
        const rows = walBreakdown?.withoutMaintenance ? readCommits(seq) : committedRows(stack, seeded, schemaArm, seq);
        verifyCommits(warmup.attempts, rows, seq);
        warmupCount = warmup.iterations;
      }
      o.checkActive();
      repeat?.startDrain();
      await sleep(1000);
      return warmupCount;
    }, warmupCount => {
      o.checkActive();
      const startSeq = channelSequence(stack, seeded);
      const expected = plan.perChannel + 1 + warmupCount;
      if (startSeq !== expected) throw new Error('Pre-sample sends did not drain to the expected Channel sequence');
      const relations = walBreakdown && resolveRelations(stack.sql, walBreakdown.withoutMaintenance);
      const counters = beforeWindow(stack, watched);
      const checkpoint = walBreakdown && walStartCheckpoint(stack.sql, counters.wal.lsn);
      const statsReset = rustValidity ? databaseStatsReset(stack) : '';
      save('before.json', { ...counters, startSeq, ...(rustValidity && { databaseStatsReset: statsReset }), ...(relations && { relations }) });
      return { counters, startSeq, statsReset, relations, checkpoint };
    }, () => {
      const sample = () => runClient({ ...o.client, name: o.names.measured, seconds: plan.seconds, rate: measuredRate, onStart: () => {
        o.onStart();
        repeat?.mark('measuredStart', false);
      } });
      return repeat ? repeat.sample(sample) : sample();
    });

    save('client.json', client);
    const after = await afterWindow(stack, watched, baseline.counters, repeat?.onLog);
    const statsReset = rustValidity ? databaseStatsReset(stack) : '';
    const relations = walBreakdown && resolveRelations(stack.sql, walBreakdown.withoutMaintenance);
    save('after.json', { ...after, ...(rustValidity && { databaseStatsReset: statsReset }), ...(relations && { relations }) });
    if (baseline.relations && relations) verifyRelations(baseline.relations, relations);
    const commits = readCommits(baseline.startSeq);
    save('commits.json', { rows: commits });
    const traces = tracesFromLogs(appLogs(), Boolean(repeat));
    const keys = new Set(client.attempts.map(a => a.key));
    const measuredTraces = traces.filter(row => keys.has(row.key));
    save('phases.json', { rows: measuredTraces });
    o.checkActive();
    checkClient(client, measuredRate ? measuredRate * plan.seconds : undefined);
    verifyCommits(client.attempts, commits, baseline.startSeq);
    const statements = statementDelta(baseline.counters, after);
    const finalWal = after.walDelta;
    if (finalWal.statsReset) throw new Error('WAL or checkpointer statistics reset during the sample');
    if (rustValidity) requireCleanWindow(finalWal, baseline.statsReset, statsReset);
    const summary = { arm, body, seconds: plan.seconds, offeredRate: measuredRate || null,
      actualRate: commits.length / plan.seconds,
      bodyBytes: Buffer.byteLength(bodies[body]), bodyScalars: [...bodies[body]].length,
      attempts: client.attempts.length, verifiedCommits: commits.length, httpMs: distribution(client.attempts.map(a => a.elapsedMs)),
      appPhasesMs: phaseDistributions(arm, commits, traces),
      ...(repeat && { windowId: repeat.id, repeat: { ...repeat.logCounts(), ...commitShape(commits, measuredTraces) } }),
      terms: termSummary(arm, commits),
      ...(rustValidity && { termHex: arm === 'A' ? null : verifiedTermBytes(arm, commits) }),
      runWal: { ...finalWal,
        maintenanceClean: finalWal.autovacuumInside.length === 0 && finalWal.autovacuumAllTables === 0 && finalWal.checkpointsInside === 0,
        lsnBytesPerVerifiedCommit: walPerCommit(finalWal.lsnBytes, commits.length) },
      statements: statementSummary(arm, statements, commits.length),
      sampledTriggerMs: triggerSummary(after.plans) };
    if (baseline.relations && baseline.checkpoint && walBreakdown) {
      const range = { start: baseline.counters.wal.lsn, end: after.wal.lsn };
      save('relation-wal.json', {
        arm: walBreakdown.withoutMaintenance ? 'R-without-maintenance' : 'R', body,
        ...relationWal(stack, range, baseline.checkpoint, baseline.relations, summary.verifiedCommits, summary.terms.total),
      });
    }
    repeat?.mark('validationComplete');
    save('summary.json', summary);
    return summary;
  } finally {
    writeFileSync(join(out, 'DIAGNOSTIC-app.log'), `${classification} #515 send probe\n${appLogs()}\n`);
  }
}
