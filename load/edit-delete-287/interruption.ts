import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { docker } from '../first-paint-1487/docker.ts';
import { containerCpuArgs } from '../harness-core/frequency-container-args.ts';
import { ownedProject } from './cleanup.ts';
import { interruptible, withScratch } from './local.ts';

export async function checkInterruptedProject(owner: string, app: string, scratch: string, native: boolean, signal: AbortSignal) {
  const project = ownedProject(owner);
  return project.run(async () => {
    const before = readdirSync(scratch);
    const child = fork(new URL('./interruption.ts', import.meta.url), [owner, app, scratch, String(native)], {execArgv: []});
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const stop = () => child.kill('SIGTERM');
    signal.addEventListener('abort', stop, {once: true});
    let ready = false;
    child.on('message', message => {
      if (message === 'running') { ready = true; stop(); }
    });
    try {
      if (signal.aborted) stop();
      const [code, terminatingSignal] = await once(child, 'exit');
      signal.throwIfAborted();
      if (!ready || code !== 42 || terminatingSignal) throw new Error('Interruption cleanup proof failed');
      project.assertEmpty();
      if (JSON.stringify(readdirSync(scratch)) !== JSON.stringify(before)) throw new Error('Interrupted project left scratch files');
      return {ready, signal: 'SIGTERM', resources: 'removed', scratch: 'removed'};
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', stop);
    }
  });
}

if (import.meta.main) {
  const [owner, app, parent, native] = process.argv.slice(2);
  if (!process.send || !owner || !app || !parent) throw new Error('Expected an interruption check child');
  const project = ownedProject(owner);
  try {
    await interruptible(signal => withScratch(parent, async () => project.run(async () => {
      const name = `ed287-interrupt-${owner}`;
      const label = ['--label', project.label];
      const network = docker(['network', 'create', ...label, name]);
      const volume = docker(['volume', 'create', ...label, name]);
      const container = docker(['run', '-d', '--pull', 'never', ...label, ...(native === 'true' ? containerCpuArgs('server') : []),
        '--network', network, '--mount', `type=volume,src=${volume},dst=/proof`,
        '--entrypoint', 'sh', app, '-ec', 'exec sleep 60']);
      if (docker(['inspect', '--format', '{{.State.Running}}', container]) !== 'true') throw new Error('Proof container stopped early');
      process.send?.('running');
      await delay(60_000, undefined, {signal});
    })));
  } catch (error) {
    if (!(error instanceof Error && (error.name === 'AbortError' || /^Interrupted by /.test(error.message)))) throw error;
    process.exitCode = 42;
  } finally { process.disconnect?.(); }
}
