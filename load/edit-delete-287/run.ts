import { resolve } from 'node:path';
import { outsideCheckout } from '../harness-core/checkout.ts';
import { root } from '../first-paint-1487/docker.ts';
import { requireResolvedCriteria } from './decisions.ts';
import { smoke } from './smoke.ts';
import { ubuntu } from './ubuntu.ts';

if (import.meta.main) {
  const [mode, out, pins, rehearsal, approval, ...extra] = process.argv.slice(2);
  if (!out || extra.length || (mode === '--smoke' && rehearsal) || (mode === '--rehearsal' && (!pins || rehearsal)) ||
      (mode === '--formal' && (!pins || !rehearsal || !approval)) || !['--smoke', '--rehearsal', '--formal'].includes(mode)) {
    throw new Error('Usage: run.ts --smoke <new output> [smoke-pins.json]\n' +
      '       run.ts --rehearsal <new output> <pins.json>\n' +
      '       run.ts --formal <new output> <pins.json> <sealed rehearsal directory> <approval.json>');
  }
  const output = resolve(out);
  if (!outsideCheckout(output, root, 'resolve')) throw new Error('Run output must be outside the checkout');
  if (mode === '--smoke') await smoke(output, pins);
  else {
    requireResolvedCriteria();
    await ubuntu(mode === '--formal' ? 'formal' : 'rehearsal', output, pins, rehearsal, approval);
  }
}
