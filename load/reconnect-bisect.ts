// Dry run: node load/reconnect-bisect.ts --from GOOD --to BAD
// After a measurement go, use node load/launch.ts --queue FILE (schema in launcher/queue.ts).
// Set hostBusy to the absolute path of the shared runs/HOST-BUSY. Use a fresh chainDir.
// For the Issue 212 job, pin a clean worktree and quote the dated go in job.go.
// Set command to ["node", "load/reconnect-bisect.ts", "--run", "--from", "GOOD", "--to", "BAD", "--out", "OUT"].
// OUT is the job's fresh absolute out path. Supply the disposable DATABASE_URL in the launcher environment.
// Three samples per visit; bad means strictly below 95% of the good endpoint median.
// Suspect a multi-step drop when the confirmed pair explains less than 60% of the endpoint drop.
// Backport without the launcher: node load/reconnect-bisect.ts --backport NEW_WORKTREE
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { git, oldProbe, prepareOldProbe } from './reconnect-212/backport.ts';
import { runBisect } from './reconnect-212/bisect-run.ts';
import { criterion } from './reconnect-212/bisect-search.ts';

const { values } = parseArgs({
  options: {
    run: { type: 'boolean', default: false },
    backport: { type: 'string' },
    from: { type: 'string', default: 'c3f782b4' },
    to: { type: 'string', default: '6aadf59b' },
    out: { type: 'string', default: 'runs/212-bisect' },
  },
});
const root = git(process.cwd(), 'rev-parse', '--show-toplevel');
if (values.backport) {
  const worktree = resolve(values.backport);
  if (values.run) throw new Error('--backport prepares a separate worktree without running measurements');
  if (existsSync(worktree)) throw new Error('--backport requires a new directory');
  prepareOldProbe(root, worktree);
  console.log(JSON.stringify({ worktree, revision: git(root, 'rev-parse', oldProbe), watermark_cap: 4 }));
} else {
  const from = git(root, 'rev-parse', '--verify', `${values.from}^{commit}`);
  const to = git(root, 'rev-parse', '--verify', `${values.to}^{commit}`);
  if (from === to) throw new Error('bisect requires distinct --from and --to commits');
  const history = git(root, 'rev-list', '--first-parent', to).split('\n');
  const end = history.indexOf(from);
  if (end === -1) throw new Error('--from must be on the first-parent history of --to');
  const commits = history.slice(0, end + 1).reverse();
  if (values.run) {
    process.exitCode = await runBisect(root, commits, resolve(values.out));
  } else {
    console.log(JSON.stringify({ dry_run: true, mode: 'throughput-binary-search', from, to,
      commits: commits.length, ...criterion, bad_when: `median < good_median * ${criterion.bad_below_fraction_of_good}`,
      out: values.out }));
  }
}
