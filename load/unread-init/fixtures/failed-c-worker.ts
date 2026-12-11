import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCWorker } from '../c-worker.ts';

runCWorker(async (_argv, capture) => {
  writeFileSync(join(capture.out, 'results.json'), '{"complete":false,"rehearsal":true,"rehearsalGate":"inconclusive"}');
  writeFileSync(join(capture.out, 'results.pending.json'), '{"complete":true}');
  process.exitCode = 1;
});
