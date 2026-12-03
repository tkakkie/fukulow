import { closeSync, constants, fstatSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parseHostBusy } from '../launcher/host-busy.ts';

function readMarker(file: string) {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile()) throw new Error('expected a regular file');
      return { stat, text: readFileSync(fd, 'utf8') };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
    throw new Error(`launcher HOST-BUSY marker is ${reason}`, { cause: error });
  }
}

export function claimBisectLaunch(env: NodeJS.ProcessEnv) {
  const { FUKULOW_HOST_BUSY: file, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: session } = env;
  if (!file || !isAbsolute(file) || !job || !session) {
    throw new Error('reconnect bisect requires an approved launcher job (HOST-BUSY path, job and session)');
  }
  const initial = readMarker(file);
  const assertOwner = (text: string) => {
    const claim = parseHostBusy(text);
    if (claim?.session !== session || !claim.jobs.includes(job)) {
      throw new Error('launcher HOST-BUSY marker does not match this job and session');
    }
  };
  assertOwner(initial.text);

  // Share the driver lock across output directories. Keep it fail-closed after a crash.
  const lock = `${file}.reconnect-bisect`;
  try {
    closeSync(openSync(lock, 'wx'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('reconnect bisect already holds the driver lock', { cause: error });
    }
    throw error;
  }
  return {
    check() {
      const { stat, text } = readMarker(file);
      assertOwner(text);
      if (stat.dev !== initial.stat.dev || stat.ino !== initial.stat.ino ||
        stat.ctimeNs !== initial.stat.ctimeNs || text !== initial.text) {
        throw new Error('launcher HOST-BUSY marker was replaced during this run');
      }
    },
    release() {
      unlinkSync(lock);
    },
  };
}
