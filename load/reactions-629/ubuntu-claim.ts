import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { parseHostBusy } from '../launcher/host-busy.ts';

export function isUbuntuHostBusy(path: string) {
  return isAbsolute(path) && basename(path) === 'HOST-BUSY' && basename(dirname(path)) === 'runs' &&
    !path.endsWith('/');
}

export function ubuntuClaim(env = process.env, read = (path: string) => readFileSync(path, 'utf8')) {
  const { FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: session } = env;
  if (marker && isUbuntuHostBusy(marker) && job && session) {
    const claim = parseHostBusy(read(marker));
    if (claim?.session === session && claim.jobs.includes(job)) return { marker, job, session };
  }
  throw new Error('Ubuntu requires the launcher to hold an absolute runs/HOST-BUSY for this job and session');
}
