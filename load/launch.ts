import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, openSync, closeSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { dockerFreeBytes, freeBytes } from './harness-core/host.ts';
import { fixedRate, launch, launchExitCode, termGraceMs, type Child, type Deps } from './launcher/launcher.ts';
import { superviseStartupQueue, type StartupSupervision } from './launcher/startup-launch.ts';
import { initializeTeardown, writeTeardown } from './startup-1367-diag/ownership.ts';
import { startupTermGraceMs } from './startup-1367-diag/teardown.ts';
import { currentPlatform } from './launcher/platform.ts';
import { parseQueue } from './launcher/queue.ts';
import { launchReactionsHostCheck } from './launcher/reactions-host-check.ts';

// Runs an approved queue of measurement jobs (#867). See load/launcher/launcher.ts.
const usage = 'node load/launch.ts --queue FILE\n' +
  'node load/launch.ts --check-reactions-629 CANDIDATE --chain-dir DIRECTORY --host-busy PATH';
const { values } = parseArgs({ options: { queue: { type: 'string' }, help: { type: 'boolean' },
  'check-reactions-629': { type: 'string' }, 'chain-dir': { type: 'string' }, 'host-busy': { type: 'string' } } });
if (values.help) { console.log(usage); process.exit(0); }

const exec = (argv: string[], cwd?: string) => {
  const c = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 });
  return { status: c.error || c.signal ? null : c.status, stdout: c.stdout ?? '' };
};

let interruptStartup: ((notifyLauncher: () => void) => void) | undefined;

// The child runs in its own process group, so escalation reaches tools such as `docker exec`.
function run(argv: string[], opts: { cwd: string; log: string; env?: Record<string, string>; startup?: StartupSupervision }): Child {
  const env = { ...process.env, ...opts.env };
  const { startup } = opts;
  if (startup) {
    initializeTeardown(startup.directory);
    writeTeardown(startup.directory, { owner: env.FUKULOW_LAUNCH_SESSION!, confirmed: false,
      reason: 'startup supervisor has not confirmed teardown' });
    env.FUKULOW_STARTUP_TEARDOWN = startup.directory;
    const supervisor = fileURLToPath(new URL('./launcher/startup-supervisor.ts', import.meta.url));
    argv = [process.execPath, supervisor, startup.output, startup.claim, ...argv];
  }
  const fd = openSync(opts.log, 'a');
  const c = spawn(argv[0], argv.slice(1), { cwd: opts.cwd, env, stdio: ['ignore', fd, fd, ...(startup ? ['ipc' as const] : [])], detached: true });
  const done = new Promise<number>(resolve => {
    c.on('error', e => { writeSync(fd, `spawn failed: ${e.message}\n`); resolve(127); });
    c.on('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  }).finally(() => closeSync(fd));
  const signalChild = (signal: NodeJS.Signals | 0) => {
    if (c.pid === undefined) return false;
    // Let the supervisor finish any Docker command already in progress on graceful shutdown.
    const target = startup && signal === 'SIGTERM' ? c.pid : -c.pid;
    try { process.kill(target, signal); return true; } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw e;
    }
  };
  if (startup) {
    let pending: (() => void) | undefined;
    let headStart: NodeJS.Timeout | undefined;
    const notify = () => {
      interruptStartup = undefined;
      clearTimeout(headStart);
      pending?.();
      pending = undefined;
    };
    // Start supervisor cleanup immediately. Let the launcher take over on exit or once
    // its normal TERM grace would cover the remainder of the startup teardown budget.
    interruptStartup = notifyLauncher => {
      if (pending) return;
      pending = notifyLauncher;
      try { signalChild('SIGTERM'); }
      catch { notify(); return; }
      headStart = setTimeout(notify, startupTermGraceMs - termGraceMs);
    };
    c.prependOnceListener('exit', notify);
    c.prependOnceListener('error', notify);
  }
  return { done, kill: (signal = 'SIGTERM') => {
    if (startup && signal === 'SIGTERM' && (c.exitCode !== null || c.signalCode !== null)) return;
    signalChild(signal);
  }, alive: () => signalChild(0) };
}

const execAsync = promisify(execFile);
// Polls for a container with the label and follows its logs; a new container is picked up after the last one ends.
// Asynchronous and abortable, so a stalled Docker daemon never blocks signals or the job's exit.
function captureLogs(label: string, file: string) {
  const stop = new AbortController();
  let follower: ReturnType<typeof spawn> | null = null;
  const follow = (id: string) => {
    const fd = openSync(file, 'a');
    let closed = false;
    const done = () => { if (!closed) { closed = true; closeSync(fd); } follower = null; };
    try {
      follower = spawn('docker', ['logs', '-f', id], { stdio: ['ignore', fd, fd] });
      follower.on('error', done);
      follower.on('exit', done);
    } catch { done(); }
  };
  const loop = async () => {
    while (!stop.signal.aborted) {
      if (follower === null) {
        try {
          const { stdout } = await execAsync('docker', ['ps', '--filter', `label=${label}`, '--format', '{{.ID}}'], { timeout: 30_000, killSignal: 'SIGKILL', signal: stop.signal });
          const id = stdout.trim().split('\n')[0];
          if (id && !stop.signal.aborted) follow(id);
        } catch { /* retried on the next poll */ }
      }
      await sleep(5_000, undefined, { signal: stop.signal }).catch(() => {});
    }
  };
  void loop();
  return () => { stop.abort(); follower?.kill('SIGTERM'); };
}

const claim = (path: string, text: string) => {
  try { writeFileSync(path, text, { flag: 'wx' }); return true; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
};
const safe = <T>(f: () => T) => { try { return f(); } catch { return null; } };

// A signal also ends the idle wait at once instead of after the current poll.
const signalled = new AbortController();
const deps: Deps = {
  platform: currentPlatform(), exec, spawn: run, captureLogs,
  exists: existsSync, read: p => safe(() => readFileSync(p, 'utf8')), claim,
  remove: p => rmSync(p, { force: true }), append: appendFileSync, write: writeFileSync,
  freeBytes: p => safe(() => freeBytes(exec(['df', '-Pk', p]).stdout)), dockerFreeBytes: image => safe(() => dockerFreeBytes(image)),
  nodeVersion: process.version, pid: process.pid, sessionId: randomUUID, now: () => new Date(), mono: () => performance.now(), sleep: ms => sleep(ms, undefined, { signal: signalled.signal }).catch(() => {}),
  pause: ms => sleep(ms),
  every: (ms, fn) => fixedRate(ms, fn, { mono: () => performance.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: h => clearTimeout(h as NodeJS.Timeout) }),
  onSignal: handler => {
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => {
      signalled.abort();
      if (interruptStartup) interruptStartup(() => handler(s));
      else handler(s);
    });
  },
};
if (values['check-reactions-629'] && values['chain-dir'] && values['host-busy'] && values.queue === undefined) {
  console.log(await launchReactionsHostCheck(values['check-reactions-629'], values['chain-dir'], values['host-busy'],
    { ...deps, isDirectory: path => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true }));
  process.exit(0);
}
if (!values.queue || values['check-reactions-629'] !== undefined || values['chain-dir'] !== undefined ||
    values['host-busy'] !== undefined) throw new Error(usage);
const queue = parseQueue(readFileSync(values.queue, 'utf8'));
if (!existsSync(queue.chainDir)) throw new Error(`chainDir does not exist: ${queue.chainDir}`);
const supervised = superviseStartupQueue(queue, deps, (argv, options, startup) => run(argv, { ...options, startup }));
const result = await launch(supervised.queue, supervised.deps);
console.log(JSON.stringify(result));
process.exit(launchExitCode(result.outcome));
