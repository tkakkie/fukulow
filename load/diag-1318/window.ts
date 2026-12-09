import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cpuFile } from '../diag-621/c3-observer.ts';
import { settleCatalogs } from '../diag-621/c3-catalog-settle.ts';
import { clockStepToleranceMs } from '../launcher/launcher.ts';
import { docker } from '../slice5/stack.ts';
import { count, delta, residualTail, sampleCoverage, tailSample, type Counters, type Sample } from './counters.ts';
import { seedMember } from './fixture.ts';
import { verifyStartingFixture, type CloneFixture, type Manifest } from './physical-fixture.ts';
import { checkWindow, type Result } from './judge.ts';
import { drainSeconds, sampleSeconds, type Window } from './plan.ts';
import { applyReloptions, checkReloptions, optionsSql, terms } from './reloptions.ts';
import { readSample } from './sample.ts';
import type { createStack } from './stack.ts';
import { parseTraffic, prepareTraffic } from './traffic.ts';
import { markSql, vacuumLog } from './vacuum-log.ts';
import { walInventory, withRetainedWal } from './wal.ts';

type Stack = Awaited<ReturnType<typeof createStack>>;
type Workload = Parameters<typeof prepareTraffic>[0];
type Placement = Parameters<typeof createStack>[3];
const dump = (dir: string, name: string, data: unknown) => writeFileSync(join(dir, name), JSON.stringify(data, null, 2) + '\n');

export async function onClone<T>(opt: {stack: Stack; arm: Window['arm']; fixture: CloneFixture; dir: string;
  walBudget: number; signal: AbortSignal},
  run: (app: string, sql: (q: string) => string, database: string, token: string, channels: string[]) => Promise<T>,
  checkSettings: (database: string, phase: 'before' | 'after') => void = opt.stack.checkSettings) {
  const {stack, dir, arm, signal, fixture} = opt;
  const database = 'stage_w_' + randomUUID().replaceAll('-', '');
  const cloneStart = performance.now();
  stack.clone(database, opt.walBudget, fixture.kind === 'qualification' && fixture.small ? 0 : undefined);
  const sql = (query: string) => stack.sql(database, query);
  let app: string | undefined;
  try {
    dump(dir, 'clone.json', {database, fileCopyMs: performance.now() - cloneStart, templateBytes: stack.bytes});
    const {channels} = verifyStartingFixture(stack, database, fixture, row => dump(dir, 'initial-visibility.json', row));
    const token = seedMember(sql, fixture.organization);
    if (fixture.kind === 'measurement') await settleCatalogs(database, stack.sql, {signal, report: evidence => dump(dir, 'catalog-settle.json', evidence)});
    checkSettings(database, 'before');
    const inherited = JSON.parse(sql(optionsSql));
    applyReloptions(sql, database, arm);
    dump(dir, 'reloptions-before.json', {inherited, effective: JSON.parse(sql(optionsSql))});
    stack.admin('CHECKPOINT;');
    app = await stack.startApp(database);
    const result = await run(app, sql, database, token, channels);
    const after = JSON.parse(sql(optionsSql));
    dump(dir, 'reloptions-after.json', after);
    checkReloptions(arm, after);
    checkSettings(database, 'after');
    return result;
  } finally {
    try { if (app) stack.removeApp(app); }
    finally { stack.drop(database); }
  }
}

async function waitForVacuums(sql: (query: string) => string, signal: AbortSignal) {
  const until = Date.now() + 300_000;
  // A completed worker must log even if its work crossed the Send boundary.
  for (;;) {
    assert.ok(Date.now() < until, 'vacuum log coverage could not be established');
    const raw = sql(`SELECT count(*) FROM pg_stat_activity WHERE backend_type='autovacuum worker';`);
    assert.match(raw, /^\d+$/, 'unreadable autovacuum workers');
    const n = count(Number(raw), 'autovacuum workers');
    if (n === 0) return;
    await sleep(250, undefined, {signal});
  }
}

export function lsnBytes(lsn: string) {
  assert.match(lsn, /^[A-F\d]+\/[A-F\d]+$/i);
  const [high, low] = lsn.split('/').map(hex => BigInt('0x' + hex));
  return (high << 32n) + low;
}

export function windowRows(before: Sample, end: Sample, drained: Sample, accepted: number) {
  const inside = delta(before, end).counters, total = delta(before, drained).counters;
  assert.equal(total.messages, accepted, 'Send ACKs and committed Message stats differ');
  assert.ok(inside.messages > 0 && inside.terms > 0, 'no in-window message or term inserts');
  return {inside, total, rowsPerSend: total.terms / accepted};
}

export function windowWal(before: Sample, closingStart: Sample, closingEnd: Sample, inside: Counters, committed: number) {
  const close = delta(closingStart, closingEnd).counters;
  assert.equal(close.vacuum, 1, 'closing VACUUM not reported by pg_stat_user_tables');
  assert.equal(close.autovacuum, 0, 'term autovacuum overlapped closing VACUUM');
  return {
    wal: inside.wal / inside.messages,
    amortizedWal: delta(before, closingEnd).counters.wal / committed,
    closingWal: close.wal,
  };
}

export async function measure(opt: {
  stack: Stack; resources: Workload; verify: Placement; window: Window; duration: number; dir: string; manifest: Manifest;
  walBudget: number; bodies: string; signal: AbortSignal; requireIdle: (ids: string[]) => void;
}) {
  const {stack, window, duration, dir, manifest, walBudget, signal} = opt;
  return onClone({...opt, arm: window.arm, fixture: {...manifest, kind: 'measurement'}}, async (app, sql, database, token, channels) => {
    const trafficSignal = AbortSignal.any([signal, AbortSignal.timeout((duration + 150) * 1000)]);
    const client = await prepareTraffic(opt.resources, stack.network, dir, opt.bodies,
      {organization: manifest.organization, channels, token, rate: window.rate, seconds: duration}, opt.verify, trafficSignal);
    const dbCpu = cpuFile(docker('inspect', '--format', '{{.State.Pid}}', stack.db));
    const appCpu = cpuFile(docker('inspect', '--format', '{{.State.Pid}}', app));
    let opening: Sample | undefined;
    const sample = (target: number) => {
      stack.checkDisk();
      const row = readSample(sql, dbCpu, target, appCpu);
      appendFileSync(join(dir, 'samples.ndjson'), JSON.stringify(row) + '\n');
      if (opening) {
        const retained = lsnBytes(row.lsn) - lsnBytes(opening.lsn);
        assert.ok(retained >= 0n && retained <= BigInt(walBudget), 'WAL retention budget crossed');
      }
      return row;
    };
    const marker = randomUUID().replaceAll('-', '');
    const run = async () => {
      const wal = walInventory(stack.db, sql);
      sql(markSql('BEGIN', marker));
      const wall = Date.now(), mono = performance.now();
      const before = readSample(sql, dbCpu, Date.now(), appCpu);
      const checkpoint = wal.start(before.lsn);
      opening = before;
      await client.release();
      const start = await client.start;
      before.target = start;
      appendFileSync(join(dir, 'samples.ndjson'), JSON.stringify(before) + '\n');
      const end = start + duration * 1000;
      const samples = [before];
      for (let target = start + sampleSeconds * 1000; target <= end; target += sampleSeconds * 1000) {
        if (target < end && Date.now() >= target + sampleSeconds * 500) continue;
        await sleep(Math.max(0, target - Date.now()), undefined, {signal});
        samples.push(sample(target));
      }
      sampleCoverage(samples, start, duration * 1000);
      const endSample = samples.at(-1)!;
      await sleep(Math.max(0, end + drainSeconds * 1000 - Date.now()), undefined, {signal});
      const stdout = await client.result;
      writeFileSync(join(dir, 'k6.log'), stdout);
      const traffic = parseTraffic(stdout, window.rate * duration);
      assert.ok(Math.abs((Date.now() - wall) - (performance.now() - mono)) < clockStepToleranceMs, 'clock changed during Send window');
      const drained = sample(Date.now());
      const {inside, total, rowsPerSend} = windowRows(before, endSample, drained, traffic.accepted);
      await waitForVacuums(sql, signal);
      sql(markSql('END', marker));
      const log = stack.log();
      writeFileSync(join(dir, 'postgres.log'), log);
      const maintenance = vacuumLog(log, marker, database, start, end, {start: before.at, end: endSample.at});
      assert.equal(maintenance.completed, inside.autovacuum, 'autovacuum log and pg_stat counts do not agree at window boundary');
      const closingStart = sample(Date.now());
      const clock = performance.now();
      sql(`SELECT pg_stat_force_next_flush();\nVACUUM ${terms};`);
      const ms = performance.now() - clock;
      const closingEnd = sample(Date.now());
      const result: Result = {...window,
        accepted: traffic.accepted, acceptedInWindow: traffic.acceptedInWindow, dropped: traffic.dropped,
        p50: traffic.p50, p95: traffic.p95, p99: traffic.p99,
        rowsPerSend, ...windowWal(before, closingStart, closingEnd, inside, total.messages),
        io: Object.entries(inside).filter(([key]) => /^io\..*\.[rw]bytes$/.test(key)).reduce((sum, [, value]) => sum + value, 0) / inside.messages,
        cpu: inside.cpu / 1_000_000 / inside.messages, duty: maintenance.duty, indexScans: maintenance.indexScans,
        tail: residualTail(samples, start + (end - start) / 2, rowsPerSend),
      };
      count(total.terms, 'committed terms');
      dump(dir, 'window.json', {start, end, traffic, result, window: delta(before, endSample), drain: delta(endSample, drained),
        closing: {...delta(closingStart, closingEnd), ms}, acceptedPerSecond: traffic.acceptedInWindow / duration,
        visibilitySeries: samples.map(sample => tailSample(sample, rowsPerSend)), maintenance});
      checkWindow(result, duration);
      dump(dir, 'relation-wal.json', {
        window: wal.window(before.lsn, endSample.lsn, checkpoint, inside.messages, inside.terms),
        closing: wal.closing(closingStart.lsn, closingEnd.lsn, checkpoint.timeline),
      });
      return result;
    };
    try {
      opt.requireIdle([stack.db, app, client.id]);
      return await withRetainedWal(stack, run);
    } finally {
      opt.resources.removeContainer(client.id);
    }
  });
}
