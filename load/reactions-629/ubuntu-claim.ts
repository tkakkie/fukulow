import { readFileSync } from 'node:fs';
import { parseHostBusy } from '../launcher/host-busy.ts';

export function ubuntuClaim(marker: string, env = process.env, read = (path: string) => readFileSync(path, 'utf8')) {
  const { FUKULOW_HOST_BUSY: file, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: session } = env;
  if (file === marker && job && session) {
    const claim = parseHostBusy(read(marker));
    if (claim?.session === session && claim.jobs.includes(job)) return { marker, job, session };
  }
  throw new Error('Ubuntu requires the launcher to hold this checkout’s runs/HOST-BUSY for this job and session');
}
