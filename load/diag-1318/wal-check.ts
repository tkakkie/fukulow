import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cpuFile } from '../diag-621/c3-observer.ts';
import { clockStepToleranceMs } from '../launcher/launcher.ts';
import { docker } from '../slice5/stack.ts';
import { guardWindowDisk } from './disk.ts';
import type { startHost } from './host.ts';
import type { Manifest } from './physical-fixture.ts';
import { drainSeconds, sampleSeconds } from './plan.ts';
import { prepareTraffic } from './traffic.ts';
import { checkDiskSpace } from './residual-abort.ts';
import { collectResidual } from './residual-cell.ts';
import { residualReport } from './residual-judge.ts';
import { cellRecordingBytes, recording, residualOrder, residualRehearsalSeconds } from './residual-plan.ts';
import { outputFree } from './residual-sampler.ts';
import { markSql, vacuumLog } from './vacuum-log.ts';
import { withRetainedWal } from './wal.ts';
import { idleWaitMs, waitForWalIdle } from './wal-check-host.ts';
import { checkpointLog, openingCheckpointSql } from './wal-check-log.ts';
import { observationDelta, readObservation, readWalDirectoryBytes } from './wal-check-observe.ts';
import { duration, order, planned, walPlan, walReport, type WalSize } from './wal-check-report.ts';
import { walSettings } from './wal-check-settings.ts';
import { parseWalTraffic } from './wal-check-traffic.ts';
import { lsnBytes, onClone } from './window.ts';

type Clone = Parameters<typeof onClone>[0];
type Common = Pick<Clone, 'stack' | 'walBudget' | 'signal'> & {
  manifest: Manifest; resources: Parameters<typeof prepareTraffic>[0]; verify: Parameters<typeof prepareTraffic>[5];
  checkHost: ReturnType<typeof startHost>['check']; out: string; bodies: string;
  residual?: {checkClaim: () => void; rehearsal: boolean};
};

function record(dir: string, name: string, value: unknown) {
  writeFileSync(join(dir, name + '.json'), JSON.stringify(value, null, 2) + '\n');
}

async function measureCell(opt: Common, dir: string, gb: WalSize, settings: ReturnType<typeof walSettings>) {
  const {stack, manifest, resources, verify, bodies, checkHost, walBudget} = opt;
  const marker = randomUUID().replaceAll('-', '');
  return onClone({...opt, dir, arm: walPlan.arm, fixture: {...manifest, kind: 'measurement'}},
    (app, sql, database, token, channels) => guardWindowDisk(stack.diskFree, dir, opt.signal, async signal => {
    const seconds = opt.residual?.rehearsal ? residualRehearsalSeconds : duration;
    const recordingMs = opt.residual ? recording.baselineMs + recording.checkpointDrainMs + recording.maxTrafficDrainMs : 0;
    const trafficSignal = AbortSignal.any([signal, AbortSignal.timeout((seconds + 150) * 1000 + recordingMs)]);
    // A 4 ms arrival interval has its last planned tick at 299,996 ms. Put the cutoff between it and k6's extra tick.
    const client = await prepareTraffic(resources, stack.network, dir, bodies,
      {organization: manifest.organization, channels, token, rate: walPlan.rate, seconds, walArrivalMs: seconds * 1000 - 2, residual: opt.residual ? true : undefined},
      verify, trafficSignal);
    try {
      if (opt.residual) {
        checkHost([stack.db, app, client.id], false, true);
        const data = await withRetainedWal(stack, () => collectResidual({dir, db: stack.db, app, database, client, marker,
          seconds, sql: query => stack.read(database, query, trafficSignal), walBudget, signal: trafficSignal, checkClaim: opt.residual!.checkClaim}));
        checkHost([stack.db, app, client.id], false);
        return {maxWalSizeGB: gb, ...data};
      }
      const pid = (id: string) => docker('inspect', '--format', '{{.State.Pid}}', id);
      const dbPid = pid(stack.db), appPid = pid(app);
      assert.match(appPid, /^[1-9]\d*$/, 'app exited before WAL check window');
      const ioFile = cpuFile(dbPid).replace(/cpu\.stat$/, 'io.stat');
      const step = sampleSeconds * 1000;
      checkHost([stack.db, app, client.id], false, true);
      return await withRetainedWal(stack, async () => {
        sql(markSql('BEGIN', marker));
        const readSql = (query: string) => stack.read(database, query, trafficSignal);
        const pgWalStartBytes = await readWalDirectoryBytes(readSql);
        record(dir, 'pg-wal-start', {bytes: pgWalStartBytes});
        const wall = Date.now(), mono = performance.now();
        const read = (target: number) => readObservation(readSql, ioFile, target);
        const before = await read(wall);
        const checkBudget = (lsn: string) => {
          const growth = lsnBytes(lsn) - lsnBytes(before.lsn);
          assert.ok(growth >= 0n && growth <= BigInt(walBudget), 'WAL retention budget crossed');
          return Number(growth);
        };
        const save = (row: object) => appendFileSync(join(dir, 'samples.ndjson'), JSON.stringify(row) + '\n');
        await client.release();
        const start = await client.start, end = start + duration * 1000;
        assert.ok(before.at <= start && start - before.at < step / 2, 'missing or late WAL check opening sample');
        save({...before, target: start});
        let last = before, missing = 0, late = 0;
        for (let target = start + step; target <= end; target += step) {
          await sleep(Math.max(0, target - Date.now()), undefined, {signal: trafficSignal});
          const gap = (reason: string) => { missing++; save({target, reason}); };
          if (target < end && Date.now() >= target + step / 2) {
            gap('sampler already late');
            continue;
          }
          let row;
          try {
            row = await read(target);
          } catch (error) {
            trafficSignal.throwIfAborted();
            if (target === end || (error as {signal?: string}).signal !== 'SIGTERM') throw error;
            gap('observer command timed out');
            continue;
          }
          checkBudget(row.lsn);
          assert.ok(lsnBytes(row.lsn) >= lsnBytes(last.lsn), 'WAL LSN regressed');
          observationDelta(last, row);
          last = row;
          if (row.at >= target + step / 2) late++;
          save(row);
        }
        assert.equal(last.target, end, 'missing WAL check ending sample');
        assert.ok(last.at >= end && last.at - end < step / 2, 'late WAL check ending sample');
        const window = observationDelta(before, last);
        await sleep(Math.max(0, end + drainSeconds * 1000 - Date.now()), undefined, {signal: trafficSignal});
        const stdout = await client.result;
        writeFileSync(join(dir, 'k6.log'), stdout);
        assert.ok(Math.abs((Date.now() - wall) - (performance.now() - mono)) < clockStepToleranceMs, 'clock changed during Send window');
        const traffic = parseWalTraffic(stdout, planned);
        const retainedWalBytes = checkBudget(await stack.read(database, 'SELECT pg_current_wal_insert_lsn()', trafficSignal));
        sql(markSql('END', marker));
        const log = stack.log();
        writeFileSync(join(dir, 'postgres.log'), log);
        const maintenance = vacuumLog(log, marker, database, start, end, {start: before.at, end: last.at});
        const checkpoints = checkpointLog(log, marker, start, end, last.at);
        assert.equal(pid(stack.db), dbPid, 'PostgreSQL container restarted or stopped');
        assert.equal(pid(app), appPid, 'app container restarted or stopped');
        checkHost([stack.db, app, client.id], false);
        return {maxWalSizeGB: gb, start, end, traffic, window, checkpoints, pgWalStartBytes, retainedWalBytes, samples: {missing, late,
          openedMs: before.at - start, closedMs: last.at - end}, maintenance: {
            ...maintenance, runningAtEnd: last.vacuumWorkers, logMinusStats: maintenance.completed - window.autovacuums,
          }};
      });
    } finally {
      resources.removeContainer(client.id);
    }
  }), (database, phase) => {
    record(dir, 'settings-' + phase, settings.check(query => stack.sql(database, query), gb));
    if (phase === 'before') stack.admin(openingCheckpointSql(marker));
  });
}

export async function runWalCheck(opt: Common) {
  const {stack, resources, out, signal, checkHost, walBudget} = opt;
  const settings = walSettings(stack.admin);
  const check = () => checkHost([stack.db], false, true);
  const cells = [];
  const schedule = opt.residual?.rehearsal ? [16] as const : opt.residual ? residualOrder : order;
  for (const [i, gb] of schedule.entries()) {
    signal.throwIfAborted();
    const directory = `wal-${i + 1}-${gb === 1 ? 'A' : 'B'}`;
    const dir = join(out, directory);
    mkdirSync(dir, {mode: 0o700});
    let remainingWait = idleWaitMs;
    const wait = (phase: string) => waitForWalIdle(check, signal, remainingWait, result => {
      remainingWait = Math.max(0, remainingWait - result.waitedMs);
      record(dir, 'host-idle-' + phase, result);
    });
    await wait('before-settings');
    stack.checkDisk(walBudget);
    if (opt.residual) checkDiskSpace(outputFree(out), recording.outputFloorBytes + cellRecordingBytes * (schedule.length - i), 0);
    resources.assertOwned('container', stack.db);
    record(dir, 'settings-applied', await settings.apply(gb, signal));
    await wait('before-clone');
    const cell = await measureCell(opt, dir, gb, settings);
    assert.equal(stack.admin('SELECT NOT EXISTS (SELECT FROM pg_replication_slots);'), 't', 'WAL retention slot remains after cell');
    if (i + 1 < schedule.length) await clearCellWal(stack.admin, settings.apply, signal, opt.residual
      ? () => stack.read('postgres', 'CHECKPOINT;', signal, recording.checkpointDrainMs) : undefined);
    stack.checkDisk();
    record(dir, 'diagnostic-cell', {label: walPlan.label, evidence: false, ...cell});
    cells.push({...cell, directory});
  }
  checkHost([stack.db], false);
  if (opt.residual) {
    const residual = cells.map(cell => {
      assert.ok('bins' in cell, 'missing residual bins');
      return cell;
    });
    if (opt.residual.rehearsal) return {label: walPlan.label, evidence: false, rehearsal: true, cells: residual};
    return {...residualReport(residual), cells: residual.map(({directory, maxWalSizeGB, start, end, traffic, samples}) =>
      ({directory, maxWalSizeGB, start, end, traffic, samples}))};
  }
  return walReport(cells.map(cell => {
    assert.ok('window' in cell, 'missing WAL check window');
    return cell;
  }));
}

export async function clearCellWal(admin: (query: string) => string, apply: ReturnType<typeof walSettings>['apply'], signal: AbortSignal,
  checkpoint: () => unknown = () => admin('CHECKPOINT;')) {
  // The app and clone are gone, so no queued Sends can write after this checkpoint.
  await apply(1, signal);
  const previous = admin('SELECT pg_current_wal_insert_lsn();');
  lsnBytes(previous);
  await checkpoint();
  assert.equal(admin(`SELECT redo_lsn >= '${previous}'::pg_lsn FROM pg_control_checkpoint();`), 't',
    'WAL check cleanup checkpoint did not advance redo past the previous cell');
}
