import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { options, usage } from './options.ts';
import { buildImages, checkRunsDir, prepareSources } from './sources.ts';

if (process.argv.slice(2).includes('--help')) console.log('images.ts ' + usage);
else {
  const o = options(process.argv.slice(2), true);
  checkRunsDir(o.runsDir);
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'fk1579-images-'));
  try { buildImages(prepareSources(o, scratch, true), o.mode === 'smoke'); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}
