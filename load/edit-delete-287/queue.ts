import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { outsideCheckout } from '../harness-core/checkout.ts';
import { root } from '../first-paint-1487/docker.ts';
import { parseQueue } from '../launcher/queue.ts';
import { sets796 } from '../harness-core/frequency-layout.ts';
import { clientScope } from '../revocation-holds-placement.ts';
import { isUbuntuHostBusy } from '../reactions-629/ubuntu-claim.ts';
import { projectLabel } from './cleanup.ts';
import { requireResolvedCriteria } from './decisions.ts';
import { checkFormalFiles } from './gate.ts';
import type { Mode } from './plan.ts';
import type { MeasurementPins } from './pins.ts';

export function queue(mode: Mode, kit: string, hostBusy: string, go: {date: string; quote: string},
  pins: MeasurementPins, owner = randomUUID(), username = userInfo().username) {
  if (!outsideCheckout(kit, root) || !isUbuntuHostBusy(hostBusy)) throw new Error('Expected an external kit and Ubuntu runs/HOST-BUSY');
  const name = `edit-delete-287-${mode}`;
  const out = join(kit, mode), chainDir = join(kit, `chain-${mode}`);
  const scope = clientScope(process.pid);
  scope.splice(scope.indexOf('--'), 0, `--property=AllowedCPUs=${sets796.client.join(',')}`);
  return parseQueue(JSON.stringify({name, chainDir, hostBusy, jobs: [{name, issue: 287, go, worktree: root,
    commit: pins.harness, out, image: pins.db, workloadLabel: `${projectLabel}=${owner}`, minFreeGiB: 60,
    requireHost: {boost: '0', policyBoost: '0', platformProfile: 'performance'},
    gate: [process.execPath, 'load/harness-core/boot-796.ts', 'check', '--measurement-user', username],
    command: [...scope,
      process.execPath, 'load/edit-delete-287/run.ts', `--${mode}`, out, join(kit, 'pins.json'),
      ...(mode === 'formal' ? [join(kit, 'rehearsal'), join(kit, 'formal-go.json')] : [])],
    env: {FUKULOW_287_OWNER: owner},
  }]}));
}

if (import.meta.main) {
  const [modeArg, directory, marker, date, quote, ...extra] = process.argv.slice(2);
  if ((modeArg !== '--rehearsal' && modeArg !== '--formal') || !directory || !marker ||
    !date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || !quote?.trim() || extra.length)
    throw new Error('Usage: queue.ts --rehearsal|--formal <kit> <HOST-BUSY> <go date> <quoted go>');
  requireResolvedCriteria();
  const mode = modeArg === '--formal' ? 'formal' : 'rehearsal', kit = resolve(directory);
  const pins = JSON.parse(readFileSync(join(kit, 'pins.json'), 'utf8')) as MeasurementPins;
  if (mode === 'formal') checkFormalFiles(pins, join(kit, 'rehearsal'), join(kit, 'formal-go.json'));
  const plan = queue(mode, kit, resolve(marker), {date, quote}, pins);
  mkdirSync(plan.chainDir);
  writeFileSync(join(kit, `queue-${mode}.json`), JSON.stringify(plan, null, 2) + '\n', {flag: 'wx'});
}
