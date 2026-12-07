import { dirname, join, resolve } from 'node:path';
import { isUbuntuHostBusy } from '../reactions-629/ubuntu-claim.ts';
import { formatHostBusy } from './host-busy.ts';
import { busyReasons, killGraceMs, settlePollMs, termGraceMs, type Child, type Deps } from './launcher.ts';

const processGroupAlive = (child: Child) => { try { return child.alive(); } catch { return true; } };

async function stopProcessGroup(child: Child, pause: Deps['pause']) {
  const gone = async (graceMs: number) => {
    for (let waited = 0; processGroupAlive(child); waited += settlePollMs) {
      if (waited >= graceMs) return false;
      await pause(settlePollMs);
    }
    return true;
  };
  const kill = (signal: 'SIGTERM' | 'SIGKILL') => { try { child.kill(signal); } catch {} };
  kill('SIGTERM');
  if (await gone(termGraceMs)) return;
  kill('SIGKILL');
  await gone(killGraceMs);
}

export async function launchReactionsHostCheck(candidate: string, chainDir: string, marker: string,
  d: Deps & { isDirectory: (path: string) => boolean }) {
  if (d.platform.name !== 'linux' || !/^[a-f0-9]{40}$/.test(candidate))
    throw new Error('The #629 host check requires Linux and a full candidate commit SHA');
  if (!isUbuntuHostBusy(marker) || !d.isDirectory(dirname(marker)))
    throw new Error('--host-busy must be an absolute runs/HOST-BUSY in an existing runs directory');
  let signalled = false;
  let stop = () => {};
  d.onSignal(() => { signalled = true; stop(); });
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
  let stopping: Promise<void> | undefined;
  // A surviving group keeps the claim even if a signal or a poll fails.
  const escalate = (running: Child) => stopping ??= stopProcessGroup(running, d.pause).catch(() => {});
  try {
    // Let Node deliver signals queued while the synchronous preflight held the event loop.
    await d.pause(0);
    if (d.read(marker) !== text) throw new Error('HOST-BUSY changed before the check');
    if (signalled) throw new Error('#629 host check interrupted before spawn');
    const running = child = d.spawn([process.execPath, 'load/reactions-629/run.ts', '--check-host', '--candidate', candidate],
      { cwd: process.cwd(), log, env: { FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: session } });
    const stopped = new Promise<null>(resolve => { stop = () => { void escalate(running).then(() => resolve(null)); }; });
    if (signalled) stop();
    const exit = await Promise.race([running.done, stopped]);
    if (signalled) throw new Error(`#629 host check interrupted; see ${log}`);
    if (exit !== 0) throw new Error(`#629 host check failed (exit ${exit}); see ${log}`);
    if (processGroupAlive(running)) throw new Error(`#629 host check exited with a live process group; see ${log}`);
    return log;
  } finally {
    stop = () => {};
    if (child && processGroupAlive(child)) {
      await escalate(child);
      if (processGroupAlive(child)) throw new Error('Host check process group still present; HOST-BUSY remains held');
    }
    if (d.read(marker) !== text) throw new Error('HOST-BUSY changed during the check');
    d.remove(marker);
  }
}
