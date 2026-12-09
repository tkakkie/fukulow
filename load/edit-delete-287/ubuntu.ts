import { dirname, join } from 'node:path';
import { openSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { startupClientPlacement } from '../../web/scripts/first-paint-startup-placement.ts';
import { linuxForeignWorkers } from '../../web/scripts/first-paint-startup-linux-processes.ts';
import { docker, root } from '../first-paint-1487/docker.ts';
import { ubuntuDocker } from '../first-paint-1487/image-environment.ts';
import { ubuntuClaim } from '../reactions-629/ubuntu-claim.ts';
import { linuxPowerSettings, linuxPowerViolations } from '../reactions-629/ubuntu-power.ts';
import { readDockerBoundary, verifyDockerSocket } from '../reactions-629/ubuntu-docker.ts';
import { commandBudget } from '../reactions-629/bounded-exec.ts';
import { ownedProject } from './cleanup.ts';
import { checkFormalFiles } from './gate.ts';
import { interruptible, withScratch } from './local.ts';
import { readMeasurementPins } from './pins.ts';
import type { Mode } from './plan.ts';
import { runSession } from './session.ts';

export async function ubuntu(mode: Mode, out: string, pinFile: string, rehearsal?: string, approval?: string) {
  const dockerInfo = ubuntuDocker();
  if (process.versions.node !== readFileSync(join(root, '.node-version'), 'utf8').trim()) throw new Error('Node version mismatch');
  const pins = readMeasurementPins(pinFile);
  if (mode === 'formal') checkFormalFiles(pins, rehearsal!, approval!);
  const claim = ubuntuClaim();
  const lock = readFileSync(claim.marker, 'utf8');
  const owner = process.env.FUKULOW_287_OWNER ?? '';
  const owned = ownedProject(owner);
  await interruptible(signal => withScratch(dirname(claim.marker), async scratch => {
    const boundary = await readDockerBoundary(commandBudget(signal));
    const guard = async () => {
      signal.throwIfAborted();
      if (readFileSync(claim.marker, 'utf8') !== lock) throw new Error('HOST-BUSY ownership changed');
      verifyDockerSocket(boundary.socket);
      startupClientPlacement();
      const ids = new Set(owned.ids('container'));
      const foreign = docker(['ps', '--no-trunc', '-q']).split('\n').filter(id => id && !ids.has(id));
      const problems = [...linuxPowerViolations(linuxPowerSettings()), ...linuxForeignWorkers(process.pid, true)];
      if (foreign.length || problems.length) throw new Error(`Host busy: ${[...foreign, ...problems].join(', ')}`);
    };
    owned.assertEmpty();
    try {
      const quietUntil = performance.now() + 180_000;
      while (performance.now() < quietUntil) {
        await guard();
        await delay(Math.max(0, Math.min(5000, quietUntil - performance.now())), undefined, {signal});
      }
      await runSession({out, scratch, signal, mode, pins, owner, guard, daemonCpuCount: boundary.info.NCPU,
        extra: {claim, dockerInfo, client: startupClientPlacement()},
        verifyEnd() {
          readMeasurementPins(pinFile, pins);
          owned.assertEmpty();
        }});
    } finally {
      try { owned.assertEmpty(); }
      catch (error) {
        // Fail closed if the launcher cannot safely hand the machine to a later job.
        const fd = openSync(claim.marker, 'r+');
        try {
          if (readFileSync(fd, 'utf8') === lock) writeFileSync(fd, `287 cleanup unconfirmed for ${owned.label}\n`);
        } finally { closeSync(fd); }
        throw error;
      }
    }
  }));
}
