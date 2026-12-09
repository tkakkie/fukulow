import { readFileSync } from 'node:fs';
import { busy } from '../startup-1367-diag/host.ts';
import { withLocalLock } from './local.ts';
import { buildImage, verifyImage, type Pins } from './pins.ts';
import { runSession } from './session.ts';
import { verifySmoke } from './smoke-checks.ts';

export async function smoke(out: string, pinPath?: string) {
  if (process.platform !== 'darwin') throw new Error('Smoke requires macOS');
  await withLocalLock(busy, async (scratch, signal, assertOwned) => {
    const pins = pinPath ? JSON.parse(readFileSync(pinPath, 'utf8')) as Pins : await buildImage(scratch, true, signal);
    if (pins.smoke !== true) throw new Error('Smoke requires a smoke image pin');
    verifyImage(pins);
    await runSession({out, scratch, signal, mode: 'rehearsal', pins, guard: async () => assertOwned(),
      verifyEnd: () => verifySmoke(out)});
  });
}
