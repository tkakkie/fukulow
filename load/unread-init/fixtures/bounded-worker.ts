import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { workerControl, type Update } from '../c-control.ts';
import { Database, image } from '../database.ts';
import type { Capture } from '../c-supervisor.ts';

const control = workerControl((message: Update) => process.send?.(message), listen => {
  process.on('message', (message: { ack?: number }) => {
    if (message.ack !== undefined) listen(message.ack);
  });
});

process.once('message', async ({ capture }: { capture: Capture }) => {
  const [mode, phase, limit] = process.argv.slice(2);
  mkdirSync(capture.temp);
  writeFileSync(join(capture.out, 'worker-pid'), String(process.pid));
  writeFileSync(join(capture.out, 'results.json'), '{"complete":false}');
  try {
    const db = mode === 'postgres' ? await openPostgres(capture) : undefined;
    await control.within('timed pair', Number(limit) * 2, { phase: 'timed-pair', point: 'point-25', repeat: 0 }, async () => {
      await control.within('timed arm', Number(limit), { phase, arm: 'eager' }, async () => {
        switch (mode) {
          case 'blocked':
            if (phase === 'output') control.validFailure('a valid structural failure before blocked artifact output');
            if (phase === 'seed') {
              execFileSync(process.execPath, ['-e',
                'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)',
                join(capture.out, 'command-pid')]);
            } else {
              // A blocked synchronous operation prevents every in-process timer from running.
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
            }
            break;
          case 'sql':
            control.evidence({ at: 2, activity: ['blocker'] });
            control.evidence({ plan: ['last plan'] });
            control.sqlFailure('ERROR:  55P03: canceling statement due to lock timeout');
            break;
          case 'valid-fail':
            control.validFailure('GC lock bracket exceeds limit');
            control.abort(new Error('GC lock bracket exceeds limit'));
            break;
          case 'invalid':
            control.abort(new Error('partial writer samples'));
            break;
          case 'not-evaluated':
            control.notEvaluated('A/A readiness failed');
            break;
          case 'postgres': {
            const idle = db!.open('postgres', 'postgres');
            await idle.query("SET application_name='1330c-test-idle'; BEGIN; INSERT INTO probe VALUES (2);");
            const writer = db!.open('postgres', 'postgres');
            await writer.query("SET application_name='1330c-test-writer'; BEGIN; INSERT INTO probe VALUES (1);");
            await writer.query('SELECT pg_sleep(600); COMMIT;');
            break;
          }
          case 'rendezvous':
            await control.within('ten-channel-sender-barrier', 800, { phase: 'ten-channel-sender-barrier' }, async () => {
              writeFileSync(join(capture.out, 'sender-arrived'), 'ok');
            });
            control.stage('ten-channel-access');
            await delay(1000);
            break;
        }
      });
    });
    if (mode !== 'missing-output') writeFileSync(join(capture.out, 'results.pending.json'), '{"complete":true}');
    process.send?.({ type: 'done', exitCode: mode === 'failed-report' ? 1 : 0 } satisfies Update, () => process.exit(0));
  } catch (error) {
    process.send?.({ type: 'failure', error: String(error) } satisfies Update, () => process.exit(1));
  }
});

async function openPostgres(capture: Capture) {
  execFileSync('docker', ['run', '-d', '--name', capture.container, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', image!]);
  const db = new Database({ name: capture.container, label: 'test=1330c', sql: {
    settings: [], reportError: control.sqlFailure,
  } });
  await db.ready();
  db.sql('CREATE TABLE probe (id integer);');
  return db;
}
