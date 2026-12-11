import { closeSync, existsSync, ftruncateSync, openSync, readFileSync, realpathSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { ubuntuClaim } from '../reactions-629/ubuntu-claim.ts';

export const cWorkloadLabel = 'io.fukulow.load=1330-c';

export function cHostGuard(roots: string[], requireLauncher: boolean, env = process.env) {
  const markers = [...new Set(roots.map(root => join(root, 'runs/HOST-BUSY')))];
  const claim = requireLauncher || env.FUKULOW_HOST_BUSY || env.FUKULOW_LAUNCH_SESSION || env.FUKULOW_LAUNCH_JOB
    ? ubuntuClaim(env) : undefined;
  const contents = claim && readFileSync(claim.marker, 'utf8');
  const check = () => {
    if (claim && readFileSync(claim.marker, 'utf8') !== contents) throw new Error('HOST-BUSY ownership changed');
    const claimedMarker = claim && realpathSync(claim.marker);
    if (markers.some(marker => existsSync(marker) && realpathSync(marker) !== claimedMarker)) {
      throw new Error('HOST-BUSY is held by another job');
    }
  };
  check();
  return { claim, check, holdOnUnconfirmedCleanup() {
    if (!claim) return;
    // Follow the launcher cleanup pattern: changing the marker prevents
    // automatic release if the original claim is still ours.
    const fd = openSync(claim.marker, 'r+');
    try {
      if (readFileSync(fd, 'utf8') === contents) {
        const bytes = writeSync(fd, '1330 C cleanup unconfirmed\n', 0);
        ftruncateSync(fd, bytes);
      }
    } finally { closeSync(fd); }
  } };
}
