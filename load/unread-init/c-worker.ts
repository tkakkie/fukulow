import { collectC } from './c-collect.ts';
import { cHostGuard } from './c-claim.ts';
import { workerControl, type Update } from './c-control.ts';
import type { Capture } from './c-supervisor.ts';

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
process.once('message', async (message: { capture: Capture }) => {
  const { capture } = message;
  try {
    await collectC(process.argv.slice(2), capture,
      cHostGuard([capture.repo, capture.common], process.platform === 'linux'), control);
    process.send?.({ type: 'done', exitCode: Number(process.exitCode ?? 0) } satisfies Update, () => process.exit(0));
  } catch (error) {
    console.error(error);
    process.send?.({ type: 'failure', error: String(error) } satisfies Update, () => process.exit(1));
  }
});
