import { fork } from 'node:child_process';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { cHostGuard } from './c-claim.ts';
import { cancelBackends, removeContainer } from './c-cleanup.ts';
import type { Location, Update } from './c-control.ts';
import { cLimitPins } from './c-limits.ts';

export interface Capture {
  repo: string;
  common: string;
  revision: string;
  dirty: string;
  pinnedNode: string;
  out: string;
  temp: string;
  container: string;
  label?: string;
}
type Stop = { outcome: 'completed' | 'cap-hit' | 'error' | 'not-evaluated'; error?: string; sqlstate?: string; limit?: string };

function evaluation(outcome: Stop['outcome'] | 'fail', error?: string) {
  switch (outcome) {
    case 'cap-hit': case 'error': return { status: 'INVALID', reason: error ?? 'incomplete collection or unverified cleanup' };
    case 'fail': return { status: 'FAIL', reason: error ?? 'a registered criterion failed' };
    case 'not-evaluated': return { status: 'NOT EVALUATED', reason: error ?? 'missing readiness proof' };
    case 'completed': return undefined;
  }
}

function group(pid: number | undefined, signal: NodeJS.Signals | 0) {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' && signal === 0) return true;
    if (code === 'ESRCH') return false;
    throw error;
  }
}

export async function superviseC(capture: Capture, argv: string[], sessionMs: number, cleanupMs: number,
    guard: Pick<ReturnType<typeof cHostGuard>, 'claim' | 'holdOnUnconfirmedCleanup'> | null, deps = { entry: new URL('./c-worker.ts', import.meta.url), cancelBackends, removeContainer },
    started = performance.now()) {
  let sessionDeadline = started + sessionMs;
  let location: Location = { phase: 'session-setup' };
  let phaseStart = started;
  let evidence: unknown;
  let planEvidence: unknown;
  let validFailure: { error: string; location: Location } | undefined;
  const windows: { name: string; at: number; arm?: Location['arm'] }[] = [];
  const manifest = () => ({ ...cLimitPins, complete: false, disposition: 'withheld', sessionMs, cleanupMs,
    label: capture.label, revision: capture.revision, claim: guard?.claim, container: capture.container, startedAt });
  const startedAt = new Date(Date.now() - (performance.now() - started)).toISOString();
  const save = async (file: string, value: unknown) => {
    const path = join(capture.out, file);
    await writeFile(path + '.partial', JSON.stringify(value, null, 2) + '\n');
    await rename(path + '.partial', path);
  };

  let interrupted: NodeJS.Signals | undefined;
  let stopCapture: ((stop: Stop) => void) | undefined;
  const interrupt = (signal: NodeJS.Signals) => {
    interrupted ??= signal;
    stopCapture?.({ outcome: 'cap-hit', error: `cancelled by ${signal}`, limit: 'cancel' });
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    await save('manifest.json', { ...manifest(), outcome: 'running' });
    if (interrupted) {
      await save('manifest.json', { ...manifest(), outcome: 'cap-hit', limit: 'cancel', location,
        elapsedMs: performance.now() - started, error: `cancelled by ${interrupted}`,
        evaluation: evaluation('cap-hit', `cancelled by ${interrupted}`), cleanup: { verified: true } });
      return 1;
    }

    // Own a process group for synchronous native work and all CLI descendants.
    const child = fork(deps.entry, argv, { detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    let timer: ReturnType<typeof setTimeout>;
    let exitCode: number | undefined;
    let stopping = false;
    let code: number | null = null;
    const exit = new Promise<void>(resolve => {
      child.once('exit', status => { code = status; resolve(); });
      child.once('error', () => resolve());
    });
    const final = await new Promise<Stop>(resolve => {
      const stop = (result: Stop) => {
        if (stopping) return;
        stopping = true;
        clearTimeout(timer);
        if (result.outcome !== 'completed') group(child.pid, 'SIGSTOP');
        resolve(result);
      };
      stopCapture = stop;
      const next = () => [{ name: 'session (cleanup reserve excluded)', at: sessionDeadline - cleanupMs }, ...windows]
        .reduce((first, item) => item.at < first.at ? item : first);
      const check = () => {
        const limit = next();
        if (performance.now() < limit.at) return true;
        stop({ outcome: 'cap-hit', limit: limit.name, error: `${limit.name} reached its wall-clock cap` });
        return false;
      };
      const arm = () => {
        clearTimeout(timer);
        const wait = Math.min(2 ** 31 - 1, Math.max(0, Math.ceil(next().at - performance.now())));
        timer = setTimeout(() => { if (check()) arm(); }, wait);
      };
      const send = (message: object) => child.send(message, error => {
        if (error && exitCode === undefined) stop({ outcome: 'error', error: String(error) });
      });
      child.on('message', (message: Update) => {
        if (stopping) return;
        if (message.type === 'valid-failure') validFailure ??= { error: message.error, location };
        if (!check()) return;
        switch (message.type) {
          case 'enter':
            location = message.location;
            phaseStart = performance.now();
            if (message.location.arm !== windows.at(-1)?.arm) { evidence = undefined; planEvidence = undefined; }
            windows.push({ name: message.name, at: phaseStart + message.ms, arm: message.location.arm });
            arm();
            send({ ack: message.id });
            break;
          case 'leave':
            windows.pop();
            arm();
            send({ ack: message.id });
            break;
          case 'stage':
            location = message.location;
            phaseStart = performance.now();
            break;
          case 'ceiling':
            sessionMs = message.ms;
            sessionDeadline = started + sessionMs;
            if (check()) arm();
            break;
          case 'evidence':
            if (message.evidence && typeof message.evidence === 'object' && 'plan' in message.evidence) planEvidence = message.evidence;
            else evidence = message.evidence;
            break;
          case 'failure':
            stop({ outcome: message.cap ? 'cap-hit' : message.notEvaluated ? 'not-evaluated' : 'error', limit: message.cap ? 'SQL' : undefined,
              error: message.error, sqlstate: message.sqlstate });
            break;
          case 'done': exitCode = message.exitCode; break;
        }
      });
      void exit.then(() => {
        if (check()) stop(exitCode === 0 && code === 0 ? { outcome: 'completed' }
          : { outcome: 'error', error: `capture worker exited with status ${code} (reported ${exitCode ?? 'no status'})` });
      });
      arm();
      if (check()) send({ capture });
    });

    const now = performance.now();
    const failure = final.outcome === 'completed' ? undefined : {
      label: capture.label, ...final, location, phaseElapsedMs: now - phaseStart, elapsedMs: now - started,
      sqlstate: final.sqlstate ?? null, lastLockEvidence: evidence, lastPlanEvidence: planEvidence, validFailure,
      evaluation: evaluation(final.outcome === 'error' && validFailure ? 'fail' : final.outcome, final.error),
    };
    const cleanupDeadline = Math.min(sessionDeadline, now + cleanupMs);
    const cleanup: { verified: boolean; backends?: unknown; error?: string } = { verified: false };
    // Write the cap record before cleanup as well as afterwards. If the output
    // filesystem stalls, cancellation and Docker cleanup still run independently.
    const early = failure && save('failure.json', failure).then(() => save('manifest.json', {
      ...manifest(), ...failure, outcome: validFailure && failure.outcome === 'error' ? 'fail' : failure.outcome, cleanup,
    })).catch(error => String(error));
    try {
      if (failure) cleanup.backends = await deps.cancelBackends(capture.container, cleanupDeadline);
    } catch (error) {
      cleanup.backends = { error: String(error) };
    } finally {
      group(child.pid, 'SIGKILL');
      if (child.connected) child.disconnect();
    }
    const groupGone = async () => {
      const deadline = Math.min(cleanupDeadline, performance.now() + 5000);
      while (group(child.pid, 0)) {
        if (performance.now() >= deadline) throw new Error('capture process group remains after SIGKILL');
        await delay(25);
      }
    };
    const cleaned = await Promise.allSettled([
      groupGone(),
      deps.removeContainer(capture.container, cleanupDeadline, Boolean(failure)),
      rm(capture.temp, { recursive: true, force: true }),
    ]);
    const cleanupErrors = cleaned.flatMap(result => result.status === 'rejected' ? [String(result.reason)] : []);
    cleanup.verified = cleanupErrors.length === 0;
    if (!cleanup.verified) {
      try { guard?.holdOnUnconfirmedCleanup(); }
      catch (error) { cleanupErrors.push(String(error)); }
      cleanup.error = cleanupErrors.join(', ');
    }

    await early;
    const lateError = interrupted ? `cancelled by ${interrupted}` : 'session reached its cleanup deadline';
    let result = interrupted || performance.now() >= sessionDeadline
      ? { label: capture.label, ...failure, outcome: 'cap-hit' as const, error: lateError,
        limit: failure?.limit ?? (interrupted ? 'cancel' : 'session cleanup'),
        location: failure?.location ?? { phase: 'cleanup' }, elapsedMs: failure?.elapsedMs ?? performance.now() - started,
        phaseElapsedMs: failure?.phaseElapsedMs ?? performance.now() - now, sqlstate: failure?.sqlstate ?? null,
        evaluation: evaluation('cap-hit', lateError) }
      : failure;
    if (!result && cleanup.verified) {
      try {
        await rename(join(capture.out, 'results.pending.json'), join(capture.out, 'results.json'));
      } catch (error) {
        const reason = `cannot finalize results: ${String(error)}`;
        result = { label: capture.label, outcome: 'error', error: reason, location: { phase: 'finalize-output' },
          phaseElapsedMs: performance.now() - now, elapsedMs: performance.now() - started, sqlstate: null,
          lastLockEvidence: evidence, lastPlanEvidence: planEvidence, validFailure, evaluation: evaluation('error', reason) };
      }
    }
    const complete = !result && cleanup.verified;
    const outcome = result?.outcome === 'cap-hit' ? 'cap-hit'
      : !cleanup.verified ? 'error' : validFailure ? 'fail' : result?.outcome ?? (complete ? 'completed' : 'error');
    if (result && result !== failure) await save('failure.json', result);
    await save('manifest.json', { ...manifest(), ...result, complete, outcome, validFailure, cleanup,
      evaluation: evaluation(outcome, result?.error ?? cleanup.error),
      ...(complete ? { disposition: undefined } : outcome === 'fail' ? { disposition: 'reject' } : {}) });
    return complete ? 0 : 1;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}
