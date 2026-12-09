import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

export function claimHost(path: string, runId: string) {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('runs/HOST-BUSY exists');
    throw error;
  }
  const claim = runId + '\n';
  try {
    writeFileSync(fd, claim);
  } catch (error) {
    unlinkSync(path);
    throw error;
  } finally {
    closeSync(fd);
  }
  return () => {
    try {
      if (readFileSync(path, 'utf8') === claim) unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  };
}
