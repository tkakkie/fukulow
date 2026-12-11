import { collectC } from './c-collect.ts';
import { cHostGuard } from './c-claim.ts';
import { workerControl, type CControl, type Update } from './c-control.ts';
import type { Capture } from './c-supervisor.ts';

export function runCWorker(collect: (argv: string[], capture: Capture, control: CControl) => Promise<void>) {
  if (!process.send) throw new Error('C worker requires the capture supervisor');
  const send = (update: Update) => process.send?.(update);
  const control = workerControl(send, listen => {
    process.on('message', (message: { ack?: number }) => {
      if (message.ack !== undefined) listen(message.ack);
    });
  });
  process.once('disconnect', () => {
    // The watchdog normally kills the group itself. Also stop if its IPC peer disappears.
    process.kill(-process.pid, 'SIGKILL');
  });
  process.once('message', async ({ capture }: { capture: Capture }) => {
    try {
      await collect(process.argv.slice(2), capture, control);
      const exitCode = Number(process.exitCode ?? 0);
      process.send?.({ type: 'done', exitCode } satisfies Update, () => process.exit(exitCode));
    } catch (error) {
      console.error(error);
      process.send?.({ type: 'failure', error: String(error) } satisfies Update, () => process.exit(1));
    }
  });
}

if (import.meta.main) runCWorker((argv, capture, control) => collectC(argv, capture,
  cHostGuard([capture.repo, capture.common], process.platform === 'linux'), control));
