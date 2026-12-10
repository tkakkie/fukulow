import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { outsideCheckout } from '../harness-core/checkout.ts';
import { assertNewOutput } from '../harness-core/host.ts';
import { sha256 } from '../harness-core/sealed-jsonl.ts';
import { parseQueue } from '../launcher/queue.ts';
import { isUbuntuHostBusy } from '../reactions-629/ubuntu-claim.ts';
import { startupCommand } from '../startup-1367-diag/startup-scope.ts';
import { cooldown, diskGiB, requireHost } from './host.ts';
import { readKit } from './kit.ts';
import { args, readGo } from './options.ts';
import { root } from './process.ts';
import { workloadLabel } from './stack.ts';

const [mode, kit, out, goFile, hostBusy, ...extra] = process.argv.slice(2);
if (!hostBusy || !isUbuntuHostBusy(hostBusy) || extra.length) throw new Error('queue.ts <mode> <kit> <new-output> <go.json> <runs/HOST-BUSY>');
const options = args([mode, kit, out, goFile]);
const go = readGo(options.goFile, options.mode);
if (!outsideCheckout(out, root) || !outsideCheckout(kit, root)) throw new Error('Keep the kit and output outside the checkout');
assertNewOutput(out);
assertNewOutput(hostBusy);
const pin = readKit(kit);
const name = `notify413-${mode}`;
const chainDir = join(kit, 'chain-' + mode);
const chain = parseQueue(JSON.stringify({
  name, chainDir, hostBusy, jobs: [{
    name, issue: 413, go, worktree: root, commit: pin.harness, out, minFreeGiB: diskGiB,
    workloadLabel, requireHost, cooldown, thermalSampleSeconds: 5,
    gate: [process.execPath, 'load/harness-core/boot-796.ts', 'check', '--measurement-user', userInfo().username],
    command: startupCommand([process.execPath, 'load/notify-413/run.ts', mode, kit, out, goFile], name, 'linux'),
    env: { NOTIFY413_SCOPE: name, NOTIFY413_GO_SHA256: sha256(readFileSync(goFile)), DBUS_SESSION_BUS_ADDRESS: 'disabled:',
      DEBUG: '', PWDEBUG: '', NODE_DEBUG: '',
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(kit, 'browsers') },
  }],
}));
mkdirSync(chainDir, { mode: 0o700 });
const path = join(kit, `queue-${mode}.json`);
writeFileSync(path, JSON.stringify(chain, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
console.log(path);
