import { join } from 'node:path';
import { writeDiagnostic } from './diagnostic-artifact.ts';
import type { ModelKind } from './model-timing.ts';

const outcomes = ['pending', 'ok', 'sql_error', 'validation_error'] as const;
export type ModelOutcome = Exclude<typeof outcomes[number], 'pending'>;

export function modelSessionTiming(targets: readonly {kind: ModelKind}[]) {
  const size = targets.length;
  const sessions = new Uint8Array(size);
  const outcomeCodes = new Uint8Array(size);
  const dispatches = new Float64Array(size);
  const sends = new Float64Array(size).fill(NaN);
  const completions = new Float64Array(size).fill(NaN);
  const releases = new Float64Array(size).fill(NaN);

  function csv() {
    const rows = ['slot,kind,sessionId,dispatchUs,sqlSentUs,sqlCompletedUs,releasedUs,outcome'];
    const value = (us: number) => Number.isNaN(us) ? '' : us;
    for (let slot = 0; slot < size; slot++) {
      if (sessions[slot] === 0) continue;
      rows.push(`${slot},${targets[slot].kind},${sessions[slot]},${dispatches[slot]},${value(sends[slot])},` +
        `${value(completions[slot])},${value(releases[slot])},${outcomes[outcomeCodes[slot]]}`);
    }
    return rows.join('\n') + '\n';
  }

  return {
    dispatch(slot: number, sessionId: number, atUs: number) {
      sessions[slot] = sessionId;
      dispatches[slot] = atUs;
    },
    sql(slot: number, sentUs: number, completedUs: number) {
      sends[slot] = sentUs;
      completions[slot] = completedUs;
    },
    release(slot: number, atUs: number, outcome: ModelOutcome) {
      releases[slot] = atUs;
      outcomeCodes[slot] = outcomes.indexOf(outcome);
    },
    save(dir: string) {
      return writeDiagnostic(join(dir, 'w2-model-sessions.csv'), csv);
    },
  };
}
