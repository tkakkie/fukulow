import { dirname, join, resolve } from 'node:path';
import { formatHostBusy } from './host-busy.ts';
import { busyReasons, type Child, type Deps } from './launcher.ts';

export async function launchReactionsHostCheck(candidate: string, chainDir: string, d: Deps) {
  if (d.platform.name !== 'linux' || !/^[a-f0-9]{40}$/.test(candidate))
    throw new Error('The #629 host check requires Linux and a full candidate commit SHA');
  const git = d.exec(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (git.status !== 0 || !git.stdout.trim()) throw new Error('Cannot locate the main checkout');
  const marker = join(dirname(git.stdout.trim()), 'runs', 'HOST-BUSY');
  const job = 'reactions-629-check-host';
  const log = join(resolve(chainDir), job + '.log');
  if (!d.exists(chainDir) || d.exists(log)) throw new Error('Use an existing check directory with a fresh check log');
  if (d.exists(marker)) throw new Error('HOST-BUSY is already held');
  const busy = busyReasons(d, marker);
  if (busy.length) throw new Error(busy.join('; '));
  const session = d.sessionId();
  const text = formatHostBusy(job, [job], d.now(), session);
  if (!d.claim(marker, text)) throw new Error('HOST-BUSY is already held');
  let child: Child | undefined;
  let signalled = false;
  try {
    d.onSignal(() => { signalled = true; child?.kill('SIGTERM'); });
    if (d.read(marker) !== text) throw new Error('HOST-BUSY changed before the check');
    child = d.spawn([process.execPath, 'load/reactions-629/run.ts', '--check-host', '--candidate', candidate],
      { cwd: process.cwd(), log, env: { FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: session } });
    const exit = await child.done;
    if (exit !== 0 || signalled) throw new Error(`#629 host check failed (exit ${exit}); see ${log}`);
    return log;
  } finally {
    if (child?.alive()) {
      child.kill('SIGKILL');
      throw new Error('Host check process group still present; HOST-BUSY remains held');
    }
    if (d.read(marker) !== text) throw new Error('HOST-BUSY changed during the check');
    d.remove(marker);
  }
}
