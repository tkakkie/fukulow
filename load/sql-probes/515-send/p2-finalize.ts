import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { p2Order } from './p2-repeat.ts';
import { repeatComparison, writeRepeatReport, type Comparison } from './p2-report.ts';
import type { runWindow } from './window.ts';

type Window = Awaited<ReturnType<typeof runWindow>>;

type Session = { id?: string; outcome?: string; reason?: string; hostBusy?: string;
  jobs?: { name?: string; out?: string; exit?: number }[]; workloadProblems?: unknown[] };
type Metadata = { launcherSession?: string; launcherJob?: string; p2Repeat?: boolean; mode?: string };

export function launcherProblem(session: Session, metadata: Metadata, out: string, mode: string) {
  if (session.outcome !== 'done') return `Launcher ${session.outcome ?? 'outcome missing'}${session.reason ? ': ' + session.reason : ''}`;
  if (session.hostBusy !== 'released' || session.workloadProblems?.length !== 0 ||
      !metadata.p2Repeat || metadata.mode !== mode || !metadata.launcherSession ||
      session.id !== metadata.launcherSession ||
      session.jobs?.filter(j => j.name === metadata.launcherJob && j.out === out && j.exit === 0).length !== 1)
    return 'Launcher session, job, output, mode or workload release does not match';
}

export function finalizeRepeat(out: string, chain: string, mode: string) {
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
  let value: Comparison;
  try {
    const session = read(join(chain, 'session.json')) as Session;
    if (session.outcome !== 'done') throw new Error(launcherProblem(session, {}, out, mode));
    const problem = launcherProblem(session, read(join(out, 'metadata.json')), out, mode);
    if (problem) throw new Error(problem);
    const status = read(join(out, 'status.json'));
    if (status.validity !== 'PENDING_LAUNCHER' || status.mode !== mode || status.outcome !== 'success' ||
        JSON.stringify(status.complete) !== JSON.stringify(p2Order.map(w => w.id)))
      throw new Error('P2 repeat did not complete all windows successfully');
    const windows = p2Order.map(w => read(join(out, w.id, 'summary.json')) as Window);
    value = repeatComparison(windows);
  } catch (error) {
    let reason = error instanceof Error ? error.message : String(error);
    try {
      const { active, failure } = read(join(out, 'status.json')) ?? {};
      if (typeof failure === 'string' && failure)
        reason += `\n${typeof active === 'string' && active ? active + ': ' : ''}${failure}`;
    } catch { /* The launcher can stop before the job writes status. */ }
    value = { validity: 'INVALID', reason };
  }
  try { mkdirSync(out, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  writeRepeatReport(out, mode, value);
  return value.validity === 'VALID';
}
