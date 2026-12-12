import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { files } from '../1579-channel-list/report.ts';
import { buildImages, checkRunsDir, prepareSources } from '../1579-channel-list/sources.ts';
import { captureErrorDetail } from '../519-unread-counts/counts-explain-error.ts';
import { options, probe } from './options.ts';
import { resolveRevisions } from './revisions.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) console.log('images.ts (--smoke | --rehearsal | --formal) --runs-dir DIR --fill-mutes [--harness-sha SHA]');
else {
  const o = options(args, true);
  let scratch: string | undefined, dir: string | undefined;
  let revisions: ReturnType<typeof resolveRevisions> | undefined;
  try {
    checkRunsDir(o.runsDir);
    dir = o.runsDir;
    revisions = resolveRevisions();
    scratch = mkdtempSync(join(realpathSync(tmpdir()), 'fk1580-images-'));
    buildImages(prepareSources({ ...o, ...revisions }, scratch, true, probe), o.mode === 'smoke', probe);
  } catch (error) {
    const invalid = ['Image setup · ' + captureErrorDetail(error)];
    const verdict = o.mode === 'formal' ? 'INVALID' : 'NOT EVIDENCE';
    console.error(verdict + ' · ' + invalid[0]);
    if (dir) {
      const failure = join(dir, '1580-' + o.mode + '-images-' + randomUUID());
      mkdirSync(failure, { mode: 0o700 });
      files(failure).json('results.json', { mode: o.mode, ...revisions, result: { verdict, invalid } });
    }
    process.exitCode = 1;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
