// Checks the approved M1 host before sampling, against the launcher's existing claim.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { platform, userInfo } from 'node:os';
import { parseHostBusy } from './launcher/host-busy.ts';
import { workers } from './launcher/launcher.ts';

type Launch = { session: string; ledger: string; hostLedger: string };
type Host = {
  platform: string; user: string; busyPath?: string; job?: string; launchSession?: string;
  read: (path: string) => string; processes: () => string; containers: () => string; pid: number;
};

export function requireM1Host(launch: Launch, host: Host = {
  platform: platform(), user: userInfo().username, busyPath: process.env.FUKULOW_HOST_BUSY,
  job: process.env.FUKULOW_LAUNCH_JOB, launchSession: process.env.FUKULOW_LAUNCH_SESSION,
  read: path => readFileSync(path, 'utf8'), pid: process.pid,
  processes: () => execFileSync('ps', ['-Ao', 'pid=,command='], { encoding: 'utf8' }),
  containers: () => execFileSync('docker', ['ps', '-q'], { encoding: 'utf8' }),
}) {
  if (host.platform !== 'linux' || host.user !== 'tomoya') throw new Error('M1 requires the approved Linux measurement user tomoya');
  if (launch.ledger !== launch.hostLedger) throw new Error('M1 requires the fixed host preflight ledger');
  const { busyPath, job, launchSession } = host;
  if (!busyPath || !job || !launchSession || launchSession !== launch.session) {
    throw new Error('M1 requires the launcher HOST-BUSY claim for this job and session');
  }
  const marker = host.read(busyPath);
  const claim = parseHostBusy(marker);
  if (claim?.session !== launchSession || !claim.jobs.includes(job)) {
    throw new Error('M1 cannot use another job or session’s HOST-BUSY claim');
  }
  const running = workers(host.processes(), host.pid);
  if (running.length) throw new Error(`M1 workers running: ${running.join(' | ')}`);
  if (host.containers().trim()) throw new Error('M1 requires an idle Docker host');
  const requireClaim = () => {
    if (host.read(busyPath) !== marker) throw new Error('M1 HOST-BUSY claim changed');
  };
  requireClaim();
  return requireClaim;
}
