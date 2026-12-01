import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { settleCatalogs } from '../diag-621/c3-catalog-settle.ts';
import { dump, json, read, runtime } from '../diag-621/c3-runtime.ts';
import { outsideCheckout } from '../harness-core/checkout.ts';
import { modeOf, stages } from '../harness-core/stages.ts';
import { command, docker } from '../slice5/stack.ts';
import { verifyContainer } from '../slice5/ubuntu-placement.ts';
import { launcherClaim, workloadLabelValue } from '../slice5/ubuntu-options.ts';
import { recordCell, retrySetup } from './cell.ts';
import { seed } from './fixture.ts';
import { rehearsal } from './judge.ts';
import { frequency } from './frequency.ts';
import { hostGuard } from './host.ts';
import { verifyPins, type Pins } from './pins.ts';
import { cellId, schedule } from './plan.ts';
import { report, requireRehearsal } from './report.ts';
import { stack } from './stack.ts';
import type { Result } from './validity.ts';

const usage = 'node load/topic-send/run.ts (--smoke | --rehearsal | --recorded) --out NEW_DIRECTORY --pins FILE --chain-dir DIR --perf-helper BINARY [--rehearsal-report FILE]';
async function main(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    help: { type: 'boolean' }, smoke: { type: 'boolean' }, rehearsal: { type: 'boolean' }, recorded: { type: 'boolean' },
    out: { type: 'string' }, pins: { type: 'string' }, 'chain-dir': { type: 'string' }, 'perf-helper': { type: 'string' },
    'rehearsal-report': { type: 'string' },
  } });
  if (values.help) { console.log(usage); return; }
  const mode = modeOf(values), chain = values['chain-dir'], helper = values['perf-helper'], rehearsalReport = values['rehearsal-report'];
  if (!values.out || !values.pins || !chain || !helper || (mode === 'recorded') !== !!rehearsalReport) throw new Error(usage);
  const root = command('git', ['rev-parse', '--show-toplevel']);
  if (resolve(process.cwd()) !== root) throw new Error('Launch from the pinned checkout root');
  const out = resolve(values.out);
  if (!outsideCheckout(out, root)) throw new Error('Output must be outside the checkout');
  mkdirSync(out, { mode: 0o700 });
  const id = `fk1007-${randomUUID().slice(0, 12)}`, owned = `io.fukulow.topic-send.run=${id}`;
  const labels = ['--label', owned, '--label', workloadLabelValue];
  const monitor = stages(out, mode, id, { includeStage: true });
  const abort = new AbortController(), signal = abort.signal;
  const interrupt = () => abort.abort(new Error('Topic-send interrupted'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const io = runtime(Infinity, `${id}-pg`, owned, signal), lab = stack(io, root, id, labels);
  const git = (args: string[]) => command('git', ['-C', root, ...args]);
  const results: Result[] = [], attempts: Result[] = [], problems: string[] = [];
  let pins: Pins | undefined, guard: ReturnType<typeof hostGuard> | undefined, fixtureDir: string | undefined;
  let created = false;
  try {
    monitor.enter('preflight');
    guard = hostGuard(out, resolve(chain));
    dump(resolve(out, 'host-preflight.json'), guard.pre);
    const manifest = pins = json<Pins>(read(resolve(values.pins)));
    const verify = () => verifyPins(manifest, root, git, args => docker(...args));
    const cells = schedule(mode);
    dump(resolve(out, 'manifest.json'), { mode, id, pins, schedule: cells, images: verify() });
    if (rehearsalReport) requireRehearsal(json(read(resolve(rehearsalReport))), manifest);
    const frequencyObserver = await frequency(resolve(helper), launcherClaim(process.env).session, signal);
    dump(resolve(out, 'frequency-calibration.json'), { calibration: frequencyObserver.calibration,
      policy: frequencyObserver.policy, floors: frequencyObserver.floors });
    fixtureDir = mkdtempSync(resolve(tmpdir(), 'fk1007-fixture-'));
    monitor.enter('settled Part D template');
    created = true;
    await lab.start(manifest.timed, () => verifyContainer(lab.pg, 'server',
      row => dump(resolve(out, 'seed-db-placement.json'), row)));
    const seedName = `${id}-seed`;
    const seedApp = await lab.app(seedName, 'seed_base', manifest.timed, false);
    verifyContainer(seedName, 'server', row => dump(resolve(out, 'seed-app-placement.json'), row));
    const data = await seed(seedApp);
    io.remove(seedName);
    await settleCatalogs('seed', io.sql, { signal, report: row => dump(resolve(out, 'seed-catalog-settle.json'), row) });
    dump(resolve(out, 'seed-fingerprint.json'), data.fingerprint);
    dump(resolve(fixtureDir, 'data.json'), data.data);
    dump(resolve(fixtureDir, 'tokens.json'), data.tokens);
    let order = 0;
    for (const cell of cells) {
      signal.throwIfAborted();
      monitor.enter(cellId(cell));
      const run = (attempt: number) => recordCell(cell, {
        out, root, fixtureDir: fixtureDir!, id, labels, pins: manifest, seed: data, runtime: io, stack: lab, signal,
        frequency: frequencyObserver, verifyPins: verify, sampling: () => monitor.startSampling(),
      }, attempt, ++order);
      let row = await run(1);
      attempts.push(row);
      if (retrySetup(row, signal.aborted)) {
        row = await run(2);
        attempts.push(row);
      }
      results.push(row);
      dump(resolve(out, 'progress.json'), { results, attempts });
      if (!row.cleanup) {
        problems.push('Cell cleanup unconfirmed');
        break;
      }
    }
    signal.throwIfAborted();
  } catch (error) { problems.push(lab.redact(error)); }
  finally {
    if (created) try {
      io.cleanup();
      const leftover = io.docker('confirm cleanup', ['ps', '-aq', '--filter', `label=${owned}`], undefined, 5000) ||
        io.docker('confirm network cleanup', ['network', 'ls', '-q', '--filter', `label=${owned}`], undefined, 5000);
      if (leftover) problems.push('Run cleanup unconfirmed');
    } catch (error) { problems.push(`Run cleanup unconfirmed: ${lab.redact(error)}`); }
    if (guard) try {
      const after = guard.finish();
      dump(resolve(out, 'host-postflight.json'), after);
      problems.push(...after.reasons);
    } catch (error) { problems.push(lab.redact(error)); }
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    const stageFailed = mode !== 'recorded' && results.some(r => r.reasons.length > 0);
    const gateFailed = mode === 'rehearsal' && !rehearsal(results).ready;
    const status = monitor.finish(() => { report(out, mode, pins, results, attempts, problems); },
      { failed: stageFailed || gateFailed || problems.length > 0, interrupted: signal.aborted,
        invalidEvidence: problems.length > 0 || mode !== 'recorded', summaryInvalidates: true });
    if (status.outcome !== 'success') {
      console.error('Topic-send did not complete its validity checks. See summary.json.');
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(process.argv.slice(2)); } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
